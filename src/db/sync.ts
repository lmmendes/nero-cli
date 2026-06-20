import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "./schema.ts";
import { importDat, describeImportError } from "./importer.ts";
import { manifestSourceId, type ManifestEntry } from "./manifest.ts";
import {
  fetchWithAudit,
  type AuditEmitter,
  type FetchOptions,
} from "../net/fetcher.ts";
import {
  acquireSyncLock,
  releaseSyncLock,
  type LockHandle,
} from "../util/lock.ts";

/** A single source's outcome, used by the reporter and stdout summary. */
export interface SourceRunReport {
  readonly entry: ManifestEntry;
  readonly status:
    | "updated"
    | "unchanged"
    | "failed"
    | "skipped";
  readonly httpStatus?: number | null;
  readonly added?: number;
  readonly bytesReceived?: number;
  readonly originUrl?: string;
  readonly finalUrl?: string;
  readonly reason?: string;
}

export interface SyncRunReport {
  readonly sources: readonly SourceRunReport[];
  readonly totalsBefore: number;
  readonly totalsAfter: number;
  readonly added: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface SyncOptions {
  readonly manifest: readonly ManifestEntry[];
  readonly dbPath: string;
  readonly cacheDir: string;
  readonly lockPath: string;
  readonly machineFilter?: string;
  readonly audit: AuditEmitter;
  /** Hook called as each source completes, before the next dispatches. */
  readonly onSourceComplete?: (report: SourceRunReport) => void;
  readonly fetchImpl?: typeof fetch;
}

export type SyncResult =
  | { readonly kind: "ok"; readonly report: SyncRunReport }
  | {
      readonly kind: "lock-contention";
      readonly holderPid: number;
      readonly liveness: string;
    }
  | { readonly kind: "fatal"; readonly reason: string };

/**
 * Run the manifest-driven DAT sync end-to-end.
 *
 * The orchestrator:
 *   - acquires a PID file lock at `lockPath`,
 *   - opens the DB at `dbPath` (creating it + migrating to schema v2),
 *   - iterates manifest entries sequentially and, for each, dispatches
 *     `fetchWithAudit` and (on a fresh 200) calls `importDat`,
 *   - records HTTP-cache metadata on `dat_source` (origin_url,
 *     final_url, etag, last_modified, fetched_at, bytes_received),
 *   - removes the cached body file after a successful import (the DB is
 *     the source of truth).
 *
 * Per-source failures do NOT abort the run — they are recorded and the
 * next source is attempted. The caller decides the exit code based on
 * the returned report.
 */
export async function runSync(options: SyncOptions): Promise<SyncResult> {
  const lock = await acquireSyncLock(options.lockPath);
  if (lock.kind !== "acquired") {
    return {
      kind: "lock-contention",
      holderPid: lock.holderPid,
      liveness: lock.liveness,
    };
  }

  try {
    return { kind: "ok", report: await runSyncLocked(options, lock.handle) };
  } catch (e) {
    return { kind: "fatal", reason: (e as Error).message };
  } finally {
    await releaseSyncLock(lock.handle);
  }
}

async function runSyncLocked(
  options: SyncOptions,
  _lock: LockHandle,
): Promise<SyncRunReport> {
  const filtered =
    options.machineFilter !== undefined
      ? options.manifest.filter(
          (e) => e.machine === options.machineFilter,
        )
      : options.manifest;

  await mkdir(dirname(options.dbPath), { recursive: true, mode: 0o700 });
  await mkdir(options.cacheDir, { recursive: true, mode: 0o700 });

  const db = new Database(options.dbPath, { create: true });
  let totalsBefore = 0;
  const reports: SourceRunReport[] = [];
  try {
    migrate(db);
    totalsBefore =
      db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
        .get()?.c ?? 0;

    for (const entry of filtered) {
      const r = await syncOneSource(db, entry, options);
      reports.push(r);
      options.onSourceComplete?.(r);
    }

    const totalsAfter =
      db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
        .get()?.c ?? 0;

    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let failed = 0;
    let skipped = 0;
    for (const r of reports) {
      if (r.status === "updated") {
        updated++;
        added += r.added ?? 0;
      } else if (r.status === "unchanged") unchanged++;
      else if (r.status === "failed") failed++;
      else if (r.status === "skipped") skipped++;
    }

    return {
      sources: reports,
      totalsBefore,
      totalsAfter,
      added,
      updated,
      unchanged,
      failed,
      skipped,
    };
  } finally {
    db.close();
  }
}

interface CachedSourceState {
  readonly etag: string | null;
  readonly lastModified: string | null;
}

function readCachedState(
  db: Database,
  sourceId: string,
): CachedSourceState | null {
  const row = db
    .query<{
      etag: string | null;
      last_modified: string | null;
    }, [string]>(
      `SELECT etag, last_modified
         FROM dat_source
        WHERE id = ? LIMIT 1`,
    )
    .get(sourceId);
  if (!row) return null;
  return { etag: row.etag, lastModified: row.last_modified };
}

async function syncOneSource(
  db: Database,
  entry: ManifestEntry,
  options: SyncOptions,
): Promise<SourceRunReport> {
  const sourceId = manifestSourceId(entry.machine);
  const cached = readCachedState(db, sourceId);

  const fetchOpts: FetchOptions = {
    audit: options.audit,
    cacheDir: options.cacheDir,
    cacheFileName: `manifest-${entry.machine}.${cacheExtensionFor(entry.format)}`,
    etag: cached?.etag ?? null,
    lastModified: cached?.lastModified ?? null,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };

  const outcome = await fetchWithAudit(entry.url, fetchOpts);

  if (outcome.kind === "failed") {
    return {
      entry,
      status: "failed",
      reason: outcome.reason,
      originUrl: entry.url,
      ...(outcome.finalUrl !== null ? { finalUrl: outcome.finalUrl } : {}),
    };
  }

  if (outcome.kind === "unchanged") {
    // Touch fetched_at and bytes_received (304 = ~0 body bytes) so
    // 'last seen' reflects this run; leave all other dat_source fields
    // byte-identical (the cache validator state is still accurate).
    db.query(
      `UPDATE dat_source
          SET fetched_at     = ?,
              bytes_received = 0,
              final_url      = COALESCE(final_url, ?)
        WHERE id = ?`,
    ).run(new Date().toISOString(), outcome.finalUrl, sourceId);
    return {
      entry,
      status: "unchanged",
      httpStatus: 304,
      originUrl: entry.url,
      finalUrl: outcome.finalUrl,
    };
  }

  // Updated: import the freshly cached file. We pass `entry.format`
  // explicitly so the importer never has to sniff bytes for sources
  // that came from the trusted built-in manifest.
  const importResult = await importDat(
    db,
    { kind: "file", path: outcome.cachedPath },
    { machine: entry.machine, format: entry.format },
  );

  if (!importResult.ok) {
    // Roll back any partial cache file; the DB import itself is
    // transactional, so a failed import leaves dat_source for this
    // source untouched.
    await safeRemove(outcome.cachedPath);
    return {
      entry,
      status: "failed",
      reason: describeImportError(importResult.error),
      originUrl: entry.url,
      finalUrl: outcome.finalUrl,
    };
  }

  // Patch the v2-only HTTP-cache columns on the row that importDat just
  // wrote. We use the importer-derived sourceId (from <header><name>),
  // but ALSO upsert under the manifest sourceId so the next run can
  // find the cached state via `manifest:<machine>`. To keep the data
  // model simple, we replace the importer's row id with the manifest id.
  rebrandSourceRow(db, importResult.value.sourceId, sourceId);
  db.query(
    `UPDATE dat_source
        SET origin_url     = ?,
            final_url      = ?,
            etag           = ?,
            last_modified  = ?,
            fetched_at     = ?,
            bytes_received = ?
      WHERE id = ?`,
  ).run(
    entry.url,
    outcome.finalUrl,
    outcome.etag,
    outcome.lastModified,
    new Date().toISOString(),
    outcome.bytesReceived,
    sourceId,
  );

  // The DB is the source of truth; we don't keep the raw DAT around.
  await safeRemove(outcome.cachedPath);

  return {
    entry,
    status: "updated",
    httpStatus: 200,
    added: importResult.value.added,
    bytesReceived: outcome.bytesReceived,
    originUrl: entry.url,
    finalUrl: outcome.finalUrl,
  };
}

function rebrandSourceRow(
  db: Database,
  fromId: string,
  toId: string,
): void {
  if (fromId === toId) return;
  db.exec("BEGIN TRANSACTION");
  try {
    // Move the dat_source row, carrying ALL importer-written columns
    // (including v2's `format`); the v2 HTTP-cache columns are
    // patched by the caller right after this call returns.
    db.query(
      `INSERT OR REPLACE INTO dat_source (id, last_imported, entry_count, sha256, format)
       SELECT ?, last_imported, entry_count, sha256, format FROM dat_source WHERE id = ?`,
    ).run(toId, fromId);
    if (fromId !== toId) {
      db.query("DELETE FROM dat_source WHERE id = ?").run(fromId);
    }
    // Re-stamp rom_hash rows that reference the old source id so
    // `nero db status` shows them under `manifest:<machine>`.
    db.query("UPDATE rom_hash SET source = ? WHERE source = ?").run(
      toId,
      fromId,
    );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function cacheExtensionFor(format: string): string {
  return format === "rdb" ? "rdb" : "dat";
}

async function safeRemove(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // best-effort
  }
}
