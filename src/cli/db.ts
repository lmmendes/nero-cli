import { parseArgs } from "node:util";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import {
  resolveCacheDir,
  resolveDbPath,
  resolveSyncLockPath,
} from "../db/location.ts";
import { migrate } from "../db/schema.ts";
import {
  importDat,
  describeImportError,
  type ImportSource,
} from "../db/importer.ts";
import { openReadOnly, isReadable } from "../db/repository.ts";
import {
  summarizeDb,
  formatBytes,
  formatTimestamp,
  formatThousands,
} from "../db/stats.ts";
import { byCanonical } from "../core/machines.ts";
import {
  MANIFEST,
  MANIFEST_SKIP_LIST,
  type ManifestEntry,
  type ManifestSkipEntry,
} from "../db/manifest.ts";
import { runSync } from "../db/sync.ts";
import { SyncReporter, type Verbosity } from "./reporter.ts";
import {
  printDbPathHelp,
  printDbStatusHelp,
  printDbSyncHelp,
  printDbUpdateHelp,
  printRootHelp,
} from "./help.ts";

export async function runDb(argv: readonly string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    printRootHelp();
    return sub ? 0 : 2;
  }

  if (sub === "path") {
    return runDbPath(argv.slice(1));
  }

  if (sub === "status") {
    return runDbStatus(argv.slice(1));
  }

  if (sub === "update") {
    return runDbUpdate(argv.slice(1));
  }

  if (sub === "sync") {
    return runDbSync(argv.slice(1));
  }

  process.stderr.write(`error: unknown 'db' subcommand: ${sub}\n`);
  printRootHelp(process.stderr);
  return 2;
}

export function runDbPath(argv: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv as string[],
      options: { help: { type: "boolean", short: "h", default: false } },
      strict: true,
    });
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  if (parsed.values.help) {
    printDbPathHelp();
    return 0;
  }
  process.stdout.write(resolveDbPath() + "\n");
  return 0;
}

export interface RunDbStatusOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly dbPath?: string;
}

export async function runDbStatus(
  argv: readonly string[],
  options: RunDbStatusOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv as string[],
      options: { help: { type: "boolean", short: "h", default: false } },
      strict: true,
    });
  } catch (e) {
    stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  if (parsed.values.help) {
    printDbStatusHelp(stdout);
    return 0;
  }

  const dbPath = options.dbPath ?? resolveDbPath();
  const repo = openReadOnly(dbPath);
  try {
    const info = await summarizeDb(dbPath, repo);

    const lines: string[] = [];
    lines.push(`hash database`);
    lines.push(`  path:           ${info.path}`);
    lines.push(`  status:         ${info.status}`);
    lines.push(`  size on disk:   ${formatBytes(info.fileSize)}`);

    if (info.status === "populated") {
      lines.push(
        `  hash entries:   ${formatThousands(info.totalEntries)} ROM dumps (one row per checksum)`,
      );
      lines.push(
        `  unique games:   ${formatThousands(info.uniqueGames)} distinct (machine, title) pairs`,
      );
      lines.push(`  last imported:  ${formatTimestamp(info.lastImportedAt)}`);

      if (info.sources.length > 0) {
        lines.push("");
        lines.push(
          `sources (${info.sources.length} ${info.sources.length === 1 ? "DAT" : "DATs"} imported):`,
        );
        const widestId = info.sources.reduce(
          (w, s) => Math.max(w, s.id.length),
          0,
        );
        for (const s of info.sources) {
          const pad = s.id.padEnd(widestId, " ");
          lines.push(
            `  - ${pad}  ${formatThousands(s.entryCount)} entries, imported ${formatTimestamp(s.lastImported)}`,
          );
        }
      }
    } else if (info.status === "missing") {
      lines.push(
        `  (run 'nero db update --from <path-or-url>' to populate the database)`,
      );
    } else if (info.status === "empty") {
      lines.push(
        `  (database file exists but contains no rows; run 'nero db update --from <path-or-url>' to populate)`,
      );
    } else {
      lines.push(
        `  (database is unreadable; remove it and run 'nero db update --from <path-or-url>' to recover)`,
      );
    }

    stdout.write(lines.join("\n") + "\n");
    return 0;
  } finally {
    if (isReadable(repo)) repo.close();
  }
}

export interface RunDbUpdateOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly dbPath?: string;
}

export async function runDbUpdate(
  argv: readonly string[],
  options: RunDbUpdateOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv as string[],
      options: {
        help: { type: "boolean", short: "h", default: false },
        from: { type: "string" },
        machine: { type: "string" },
      },
      strict: true,
    });
  } catch (e) {
    stderr.write(`error: ${(e as Error).message}\n`);
    printDbUpdateHelp(stderr);
    return 2;
  }

  if (parsed.values.help) {
    printDbUpdateHelp(stdout);
    return 0;
  }

  const from = parsed.values.from;
  if (!from) {
    stderr.write(
      "error: --from <path-or-url> is required (built-in default DAT sources are not configured in v1)\n",
    );
    printDbUpdateHelp(stderr);
    return 2;
  }

  const source: ImportSource =
    /^https?:\/\//i.test(from) ? { kind: "url", url: from } : { kind: "file", path: from };

  const dbPath = options.dbPath ?? resolveDbPath();
  try {
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  } catch (e) {
    stderr.write(
      `error: could not create db directory: ${(e as Error).message}\n`,
    );
    return 2;
  }

  const db = new Database(dbPath, { create: true });
  try {
    migrate(db);

    const machineOpt = parsed.values.machine;
    const result = await importDat(
      db,
      source,
      machineOpt !== undefined ? { machine: machineOpt } : {},
    );
    if (!result.ok) {
      stderr.write(`error: ${describeImportError(result.error)}\n`);
      return 2;
    }
    const { added, total, sourceId } = result.value;
    stdout.write(
      `imported ${added} entries from ${sourceId} (db now contains ${total} entries)\n`,
    );
    return 0;
  } finally {
    db.close();
  }
}

export interface RunDbSyncOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly dbPath?: string;
  readonly cacheDir?: string;
  readonly lockPath?: string;
  readonly manifest?: readonly ManifestEntry[];
  readonly skipList?: readonly ManifestSkipEntry[];
  readonly fetchImpl?: typeof fetch;
}

export async function runDbSync(
  argv: readonly string[],
  options: RunDbSyncOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const manifest = options.manifest ?? MANIFEST;
  const skipList = options.skipList ?? MANIFEST_SKIP_LIST;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv as string[],
      options: {
        help: { type: "boolean", short: "h", default: false },
        machine: { type: "string" },
        "list-sources": { type: "boolean", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        quiet: { type: "boolean", short: "q", default: false },
      },
      strict: true,
    });
  } catch (e) {
    stderr.write(`error: ${(e as Error).message}\n`);
    printDbSyncHelp(stderr);
    return 2;
  }

  if (parsed.values.help) {
    printDbSyncHelp(stdout);
    return 0;
  }

  if (parsed.values.verbose && parsed.values.quiet) {
    stderr.write("error: --verbose and --quiet are mutually exclusive\n");
    return 2;
  }

  const verbosity: Verbosity = parsed.values.verbose
    ? "verbose"
    : parsed.values.quiet
      ? "quiet"
      : "default";

  if (parsed.values["list-sources"]) {
    return listSources(stdout, manifest, skipList);
  }

  // Validate --machine before any DB or network work, so a typo exits 2
  // with no side effects.
  const machineFilter = parsed.values.machine;
  if (machineFilter !== undefined) {
    if (!byCanonical(machineFilter)) {
      stderr.write(
        `error: unknown machine '${machineFilter}'. Run 'nero db sync --list-sources' to see supported machines.\n`,
      );
      return 2;
    }
    const skipped = skipList.find((s) => s.machine === machineFilter);
    if (skipped) {
      stderr.write(
        `error: machine '${machineFilter}' is on the manifest skip-list — ${skipped.reason}\n`,
      );
      return 2;
    }
    const present = manifest.some((e) => e.machine === machineFilter);
    if (!present) {
      stderr.write(
        `error: machine '${machineFilter}' is not in the built-in source manifest.\n`,
      );
      return 2;
    }
  }

  const dbPath = options.dbPath ?? resolveDbPath();
  const cacheDir = options.cacheDir ?? resolveCacheDir();
  const lockPath = options.lockPath ?? resolveSyncLockPath();

  try {
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  } catch (e) {
    stderr.write(
      `error: could not create db directory: ${(e as Error).message}\n`,
    );
    return 2;
  }

  const reporter = new SyncReporter({ stderr, verbosity });
  const filtered =
    machineFilter !== undefined
      ? manifest.filter((e) => e.machine === machineFilter)
      : manifest;
  reporter.startup(filtered.length, dbPath);

  const result = await runSync({
    manifest,
    dbPath,
    cacheDir,
    lockPath,
    ...(machineFilter !== undefined ? { machineFilter } : {}),
    audit: { audit: (m, u) => reporter.audit(m, u) },
    onSourceComplete: (r) => reporter.source(r),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  if (result.kind === "lock-contention") {
    stderr.write(
      `error: another 'nero db sync' is already running (pid ${result.holderPid}, ${result.liveness}). ` +
        `If that process is gone, remove ${lockPath} and retry.\n`,
    );
    return 2;
  }

  if (result.kind === "fatal") {
    stderr.write(`error: ${result.reason}\n`);
    return 2;
  }

  const dbTotal = result.report.totalsAfter;
  const summary = reporter.summary(result.report, dbTotal);
  stdout.write(`${summary}\n`);

  if (result.report.failed > 0) {
    return result.report.updated + result.report.unchanged > 0 ? 1 : 1;
  }
  return 0;
}

function listSources(
  stdout: NodeJS.WriteStream,
  manifest: readonly ManifestEntry[],
  skipList: readonly ManifestSkipEntry[],
): number {
  const widestMachine = manifest.reduce(
    (w, e) => Math.max(w, e.machine.length),
    0,
  );
  const widestLabel = manifest.reduce(
    (w, e) => Math.max(w, e.label.length),
    0,
  );
  const lines: string[] = [];
  lines.push(`built-in source manifest (${manifest.length} entries):`);
  for (const entry of manifest) {
    const m = entry.machine.padEnd(widestMachine, " ");
    const l = entry.label.padEnd(widestLabel, " ");
    lines.push(`  ${m}  ${l}  ${entry.url}`);
  }
  if (skipList.length > 0) {
    lines.push("");
    lines.push(
      `not synced (${skipList.length} machine${skipList.length === 1 ? "" : "s"} known to Nero but absent from the manifest):`,
    );
    for (const skipped of skipList) {
      const m = skipped.machine.padEnd(widestMachine, " ");
      lines.push(`  ${m}  ${skipped.reason}`);
    }
  }
  stdout.write(lines.join("\n") + "\n");
  return 0;
}
