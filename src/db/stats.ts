import { stat } from "node:fs/promises";
import { type Repo, isReadable } from "./repository.ts";
import type { DbStatus } from "../core/catalog.ts";

export interface DbSourceInfo {
  readonly id: string;
  readonly entryCount: number;
  readonly lastImported: string;
  readonly sha256: string | null;
}

export interface DbInfo {
  readonly path: string;
  readonly status: DbStatus;
  readonly fileSize: number;
  readonly totalEntries: number;
  readonly uniqueGames: number;
  readonly lastImportedAt: string | null;
  readonly sources: readonly DbSourceInfo[];
}

export async function summarizeDb(path: string, repo: Repo): Promise<DbInfo> {
  let fileSize = 0;
  try {
    const info = await stat(path);
    fileSize = info.size;
  } catch {
    fileSize = 0;
  }

  if (!isReadable(repo)) {
    return {
      path,
      status: repo.status,
      fileSize,
      totalEntries: 0,
      uniqueGames: 0,
      lastImportedAt: null,
      sources: [],
    };
  }

  let totalEntries = 0;
  let uniqueGames = 0;
  let lastImportedAt: string | null = null;
  const sources: DbSourceInfo[] = [];

  try {
    totalEntries =
      repo.db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
        .get()?.c ?? 0;

    uniqueGames =
      repo.db
        .query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM (SELECT DISTINCT machine, title FROM rom_hash)",
        )
        .get()?.c ?? 0;

    lastImportedAt =
      repo.db
        .query<{ ts: string | null }, []>(
          "SELECT MAX(last_imported) AS ts FROM dat_source",
        )
        .get()?.ts ?? null;

    const rows = repo.db
      .query<DbSourceInfo, []>(
        `SELECT id,
                entry_count   AS entryCount,
                last_imported AS lastImported,
                sha256
           FROM dat_source
          ORDER BY id ASC`,
      )
      .all();
    for (const r of rows) sources.push(r);
  } catch {
    // leave defaults; status will already reflect "corrupt"
  }

  return {
    path,
    status: repo.status,
    fileSize,
    totalEntries,
    uniqueGames,
    lastImportedAt,
    sources,
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatTimestamp(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}

export function formatThousands(n: number): string {
  return n.toLocaleString("en-US");
}
