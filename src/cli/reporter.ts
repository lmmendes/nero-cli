import type { Classification } from "../core/classifier.ts";
import type { DbStatus } from "../core/catalog.ts";
import {
  type DbInfo,
  formatBytes,
  formatTimestamp,
  formatThousands,
} from "../db/stats.ts";
import type { SourceRunReport, SyncRunReport } from "../db/sync.ts";

export type Verbosity = "quiet" | "default" | "verbose";

export interface ReporterOptions {
  readonly stderr?: NodeJS.WriteStream;
  readonly verbosity?: Verbosity;
  readonly isTTY?: boolean;
  readonly now?: () => number;
  /** Minimum ms between in-place TTY redraws. Defaults to 100ms. */
  readonly tickIntervalMs?: number;
  /** Emit a non-TTY progress line every N files. Defaults to 100. */
  readonly nonTtyEveryNFiles?: number;
}

export interface SummaryInputs {
  readonly totalScanned: number;
  readonly byHash: number;
  readonly byFilename: number;
  readonly byFolderHint: number;
  readonly unidentified: number;
  readonly mixed: number;
  readonly dbStatus: DbStatus;
  readonly dbEntryCount: number;
  readonly warnings: number;
}

const CLEAR_LINE = "\r\x1b[2K";

export class Reporter {
  private readonly stderr: NodeJS.WriteStream;
  private readonly verbosity: Verbosity;
  private readonly isTTY: boolean;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly nonTtyEveryNFiles: number;

  private fileCount = 0;
  private unidentifiedCount = 0;
  private byHashCount = 0;
  private byFilenameCount = 0;
  private byFolderHintCount = 0;
  private hasInPlaceLine = false;
  private lastFlushMs = 0;

  constructor(opts: ReporterOptions = {}) {
    this.stderr = opts.stderr ?? process.stderr;
    this.verbosity = opts.verbosity ?? "default";
    this.isTTY =
      opts.isTTY ??
      Boolean((this.stderr as { isTTY?: boolean }).isTTY);
    this.now = opts.now ?? (() => Date.now());
    this.tickIntervalMs = opts.tickIntervalMs ?? 100;
    this.nonTtyEveryNFiles = opts.nonTtyEveryNFiles ?? 100;
  }

  startup(libraryRoot: string, db: DbInfo): void {
    if (this.verbosity === "quiet") return;
    this.stderr.write(`scanning ${libraryRoot}\n`);
    this.stderr.write(`  ${describeDbForBanner(db)}\n`);
  }

  beginWalk(): void {
    if (this.verbosity === "quiet") return;
    this.stderr.write(`walking & classifying...\n`);
  }

  fileClassified(c: Classification): void {
    this.fileCount++;
    if (c.source === "hash") this.byHashCount++;
    else if (c.source === "filename") this.byFilenameCount++;
    else if (c.source === "folder-hint") this.byFolderHintCount++;
    else this.unidentifiedCount++;

    if (this.verbosity === "quiet") return;

    if (this.verbosity === "verbose") {
      this.clearInPlace();
      const tag = c.machine ? c.machine.displayName : "unidentified";
      const idx = String(this.fileCount).padStart(5, " ");
      this.stderr.write(
        `  [${idx}] ${c.file.relativePath} → ${tag} (${c.source})\n`,
      );
      return;
    }

    if (this.isTTY) {
      const ts = this.now();
      if (ts - this.lastFlushMs < this.tickIntervalMs) return;
      this.lastFlushMs = ts;
      this.writeInPlace(this.progressLine());
    } else if (this.fileCount % this.nonTtyEveryNFiles === 0) {
      this.stderr.write(`  ${this.progressLine()}\n`);
    }
  }

  endWalk(): void {
    if (this.verbosity === "quiet") return;
    this.clearInPlace();
    if (this.fileCount === 0) {
      this.stderr.write(`  no files found\n`);
    } else {
      this.stderr.write(`  ${this.progressLine()}\n`);
    }
  }

  phase(name: string, detail?: string): void {
    if (this.verbosity === "quiet") return;
    this.clearInPlace();
    const suffix = detail ? ` (${detail})` : "";
    this.stderr.write(`${name}${suffix}\n`);
  }

  warning(message: string): void {
    this.clearInPlace();
    this.stderr.write(`warning: ${message}\n`);
  }

  error(message: string): void {
    this.clearInPlace();
    this.stderr.write(`error: ${message}\n`);
  }

  summary(s: SummaryInputs): void {
    if (this.verbosity === "quiet") return;
    this.clearInPlace();
    const dbNote =
      s.dbStatus === "populated"
        ? `hash db: ${s.dbEntryCount} entries`
        : `hash db: ${s.dbStatus} (filename fallback used)`;
    this.stderr.write(
      `summary: ${s.totalScanned} scanned, ${s.byHash} by hash, ${s.byFilename} by filename, ${s.byFolderHint} by folder, ${s.unidentified} unidentified, ${s.mixed} mixed; ${dbNote}; ${s.warnings} warning(s)\n`,
    );
  }

  private progressLine(): string {
    const parts: string[] = [`${this.fileCount} files`];
    if (this.byHashCount > 0) parts.push(`${this.byHashCount} by hash`);
    if (this.byFilenameCount > 0)
      parts.push(`${this.byFilenameCount} by filename`);
    if (this.byFolderHintCount > 0)
      parts.push(`${this.byFolderHintCount} by folder`);
    if (this.unidentifiedCount > 0)
      parts.push(`${this.unidentifiedCount} unidentified`);
    return parts.join(", ");
  }

  private writeInPlace(text: string): void {
    this.stderr.write(`\r${text}`);
    this.hasInPlaceLine = true;
  }

  private clearInPlace(): void {
    if (!this.hasInPlaceLine) return;
    this.stderr.write(CLEAR_LINE);
    this.hasInPlaceLine = false;
  }
}

/**
 * Emit progress lines for `nero db sync` to stderr, mirroring how the
 * scan reporter narrates phases. Designed to be wired up via `runSync`'s
 * `onSourceComplete` callback (one call per manifest entry).
 */
export class SyncReporter {
  private readonly stderr: NodeJS.WriteStream;
  private readonly verbosity: Verbosity;

  constructor(opts: ReporterOptions = {}) {
    this.stderr = opts.stderr ?? process.stderr;
    this.verbosity = opts.verbosity ?? "default";
  }

  /** Audit hook compatible with `AuditEmitter` from `src/net/fetcher.ts`. */
  audit(method: "GET", url: string): void {
    // The audit guarantee is unconditional; users cannot opt out. Even
    // in `--quiet` mode every outbound URL is announced before dispatch.
    this.stderr.write(`${method} ${url}\n`);
  }

  startup(totalSources: number, dbPath: string): void {
    if (this.verbosity === "quiet") return;
    this.stderr.write(
      `syncing ${totalSources} ${totalSources === 1 ? "source" : "sources"} → ${dbPath}\n`,
    );
  }

  source(report: SourceRunReport): void {
    if (this.verbosity === "quiet" && report.status !== "failed") return;
    const tag = `[${report.entry.machine}]`;
    if (report.status === "updated") {
      const bytes = report.bytesReceived ?? 0;
      const added = report.added ?? 0;
      this.stderr.write(
        `${tag} 200 OK, ${formatBytes(bytes)}, +${formatThousands(added)} entries\n`,
      );
    } else if (report.status === "unchanged") {
      this.stderr.write(`${tag} 304 unchanged\n`);
    } else if (report.status === "skipped") {
      this.stderr.write(`${tag} skipped\n`);
    } else {
      this.stderr.write(`${tag} failed: ${report.reason ?? "unknown"}\n`);
    }
  }

  summary(report: SyncRunReport, dbTotalEntries: number): string {
    const total = report.sources.length;
    const ok = report.updated + report.unchanged;
    const headline =
      `synced ${ok}/${total} sources ` +
      `(${report.unchanged} unchanged, ${report.updated} updated, ${report.failed} failed); ` +
      `imported ${formatThousands(report.added)} new entries ` +
      `(db now contains ${formatThousands(dbTotalEntries)} entries)`;
    if (this.verbosity !== "quiet") this.stderr.write(`${headline}\n`);
    return headline;
  }

  fatal(message: string): void {
    this.stderr.write(`error: ${message}\n`);
  }
}

function describeDbForBanner(db: DbInfo): string {
  switch (db.status) {
    case "populated": {
      const parts = [`${formatThousands(db.totalEntries)} entries`];
      if (db.fileSize > 0) parts.push(formatBytes(db.fileSize));
      if (db.lastImportedAt) {
        parts.push(`last imported ${formatTimestamp(db.lastImportedAt)}`);
      }
      return `hash database: ${parts.join(", ")}`;
    }
    case "missing":
      return "hash database: missing (using filename heuristics — run 'nero db update --from <path-or-url>' to populate)";
    case "empty":
      return "hash database: empty (using filename heuristics — run 'nero db update --from <path-or-url>' to populate)";
    case "corrupt":
      return "hash database: corrupt (using filename heuristics — run 'nero db update --from <path-or-url>' to recover)";
  }
}
