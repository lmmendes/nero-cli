import { join, basename } from "node:path";
import { rename, writeFile, unlink } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  validateLibraryRoot,
  describeLibraryRootError,
  isInsideRoot,
} from "../util/paths.ts";
import { walk } from "../core/walker.ts";
import { classify, type Classification } from "../core/classifier.ts";
import { openReadOnly, isReadable } from "../db/repository.ts";
import { resolveDbPath } from "../db/location.ts";
import { summarizeDb } from "../db/stats.ts";
import {
  render,
  type ScanReport,
  type MixedPlacement,
} from "../core/catalog.ts";
import { detect as detectMixedPlacements } from "../core/mixed.ts";
import { printScanHelp } from "./help.ts";
import { Reporter, type Verbosity } from "./reporter.ts";

export interface RunScanOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly env?: Record<string, string | undefined>;
  /** Override the resolved hash-DB path (testing convenience). */
  readonly dbPath?: string;
  /** Force a verbosity (otherwise parsed from --quiet/--verbose flags). */
  readonly verbosity?: Verbosity;
  /** Force TTY-style progress (otherwise auto-detected from stderr.isTTY). */
  readonly isTTY?: boolean;
  /**
   * Optional injection point for the mixed-placement detector. Wired up
   * by US2; defaults to "no mixed placements".
   */
  readonly detectMixed?: (
    classifications: readonly Classification[],
    libraryRoot: string,
  ) => readonly MixedPlacement[];
}

export async function runScan(
  argv: readonly string[],
  options: RunScanOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv as string[],
      options: {
        help: { type: "boolean", short: "h", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        quiet: { type: "boolean", short: "q", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    stderr.write(`error: ${(e as Error).message}\n`);
    printScanHelp(stderr);
    return 2;
  }

  if (parsed.values.help) {
    printScanHelp(stdout);
    return 0;
  }

  if (parsed.values.verbose && parsed.values.quiet) {
    stderr.write(`error: --verbose and --quiet are mutually exclusive\n`);
    return 2;
  }

  const folder = parsed.positionals[0];
  if (!folder) {
    stderr.write("error: missing required argument <folder>\n");
    printScanHelp(stderr);
    return 2;
  }

  const verbosity: Verbosity =
    options.verbosity ??
    (parsed.values.quiet
      ? "quiet"
      : parsed.values.verbose
        ? "verbose"
        : "default");

  const reporter = new Reporter({
    stderr,
    verbosity,
    ...(options.isTTY !== undefined ? { isTTY: options.isTTY } : {}),
  });

  const validated = await validateLibraryRoot(folder);
  if (!validated.ok) {
    reporter.error(describeLibraryRootError(validated.error));
    return 2;
  }
  const root = validated.value;

  const dbPath = options.dbPath ?? resolveDbPath();
  const repo = openReadOnly(dbPath);
  const dbInfo = await summarizeDb(dbPath, repo);
  const dbEntryCount = dbInfo.totalEntries;

  reporter.startup(shortenForDisplay(root), dbInfo);
  reporter.beginWalk();

  const classifications: Classification[] = [];
  let warnings = 0;

  try {
    for await (const file of walk({ root })) {
      try {
        const c = await classify(file, repo);
        classifications.push(c);
        reporter.fileClassified(c);
      } catch (e) {
        warnings++;
        reporter.warning(
          `failed to classify ${file.relativePath}: ${(e as Error).message}`,
        );
      }
    }
  } finally {
    if (isReadable(repo)) repo.close();
  }

  reporter.endWalk();

  const detectMixed = options.detectMixed ?? detectMixedPlacements;
  const mixedPlacements = detectMixed(classifications, root);
  reporter.phase(
    "detecting mixed placements",
    `${mixedPlacements.length} found`,
  );

  const report: ScanReport = {
    libraryRoot: root,
    libraryRootDisplay: shortenForDisplay(root),
    classifications,
    mixedPlacements,
    dbStatus: repo.status,
    dbEntryCount,
    generatedAt: new Date(),
  };

  const markdown = render(report);
  const target = join(root, "CATALOG.md");
  if (!isInsideRoot(root, target)) {
    reporter.error(`refusing to write CATALOG.md outside library root`);
    return 2;
  }

  reporter.phase("writing CATALOG.md");
  const tmp = join(root, `.CATALOG.md.tmp.${process.pid}`);
  try {
    await writeFile(tmp, markdown, { encoding: "utf8" });
    await rename(tmp, target);
  } catch (e) {
    reporter.error(`failed to write catalog: ${(e as Error).message}`);
    try {
      await unlink(tmp);
    } catch {
      // ignore
    }
    return 2;
  }

  const totalScanned = classifications.length;
  const byHash = classifications.filter((c) => c.source === "hash").length;
  const byFilename = classifications.filter(
    (c) => c.source === "filename",
  ).length;
  const byFolderHint = classifications.filter(
    (c) => c.source === "folder-hint",
  ).length;
  const unidentified = classifications.filter(
    (c) => c.source === "unidentified",
  ).length;
  reporter.summary({
    totalScanned,
    byHash,
    byFilename,
    byFolderHint,
    unidentified,
    mixed: mixedPlacements.length,
    dbStatus: repo.status,
    dbEntryCount,
    warnings,
  });

  stdout.write(`wrote catalog: ${target}\n`);
  return warnings > 0 ? 1 : 0;
}

function shortenForDisplay(absPath: string): string {
  const home = process.env["HOME"] ?? "";
  if (home && absPath.startsWith(home)) {
    return "~" + absPath.slice(home.length);
  }
  return basename(absPath) || absPath;
}
