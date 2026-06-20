import { describe, test, expect } from "bun:test";
import { Reporter } from "../../src/cli/reporter.ts";
import { byCanonical } from "../../src/core/machines.ts";
import type { Classification } from "../../src/core/classifier.ts";
import type { DbInfo } from "../../src/db/stats.ts";
import type { DbStatus } from "../../src/core/catalog.ts";

function dbInfo(overrides: Partial<DbInfo> & { status: DbStatus }): DbInfo {
  return {
    path: "/tmp/hashes.db",
    fileSize: 0,
    totalEntries: 0,
    uniqueGames: 0,
    lastImportedAt: null,
    sources: [],
    ...overrides,
  };
}

interface MemStream {
  readonly fd: number;
  readonly write: (chunk: string) => boolean;
  readonly toString: () => string;
}
function memStream(): MemStream {
  const chunks: string[] = [];
  return {
    fd: 2,
    write(c: string) {
      chunks.push(c);
      return true;
    },
    toString() {
      return chunks.join("");
    },
  };
}

function classification(
  fileName: string,
  ext: string,
  canonical: string | null,
  source: "hash" | "filename" | "folder-hint" | "unidentified",
): Classification {
  const machine = canonical ? byCanonical(canonical) ?? null : null;
  return {
    file: {
      absolutePath: `/abs/${fileName}`,
      relativePath: fileName,
      fileName,
      extension: ext,
      size: 0,
    },
    machine,
    title: fileName.replace(/\.[^.]+$/, ""),
    source,
    hashes: null,
  };
}

describe("Reporter", () => {
  test("default mode (non-TTY): emits banner, walking line, periodic counts, and end summary", () => {
    const out = memStream();
    const r = new Reporter({
      stderr: out as unknown as NodeJS.WriteStream,
      verbosity: "default",
      isTTY: false,
      nonTtyEveryNFiles: 5,
    });
    r.startup("~/Roms", dbInfo({ status: "missing" }));
    r.beginWalk();
    for (let i = 0; i < 12; i++) {
      r.fileClassified(classification(`Game${i}.nes`, "nes", "nes", "filename"));
    }
    r.endWalk();
    r.phase("detecting mixed placements", "1 found");
    r.phase("writing CATALOG.md");
    r.summary({
      totalScanned: 12,
      byHash: 0,
      byFilename: 12,
      byFolderHint: 0,
      unidentified: 0,
      mixed: 1,
      dbStatus: "missing",
      dbEntryCount: 0,
      warnings: 0,
    });

    const s = out.toString();
    expect(s).toContain("scanning ~/Roms\n");
    expect(s).toContain("hash database: missing (using filename heuristics");
    expect(s).toContain("walking & classifying...\n");
    expect(s).toContain("5 files");
    expect(s).toContain("10 files");
    expect(s).toContain("12 files, 12 by filename\n");
    expect(s).toContain("detecting mixed placements (1 found)\n");
    expect(s).toContain("writing CATALOG.md\n");
    expect(s).toContain("summary: 12 scanned");
    expect(s).not.toContain("\r");
  });

  test("TTY mode: writes \\r-prefixed in-place updates, throttled by tickIntervalMs", () => {
    const out = memStream();
    let now = 0;
    const r = new Reporter({
      stderr: out as unknown as NodeJS.WriteStream,
      verbosity: "default",
      isTTY: true,
      tickIntervalMs: 100,
      now: () => now,
    });
    r.beginWalk();

    now = 0;
    r.fileClassified(classification("a.nes", "nes", "nes", "filename"));
    now = 50;
    r.fileClassified(classification("b.nes", "nes", "nes", "filename"));
    now = 200;
    r.fileClassified(classification("c.nes", "nes", "nes", "filename"));
    r.endWalk();

    const s = out.toString();
    const carriageReturns = (s.match(/\r/g) ?? []).length;
    expect(carriageReturns).toBeGreaterThan(0);
    expect(s).toContain("3 files");
  });

  test("verbose mode: emits a per-file line", () => {
    const out = memStream();
    const r = new Reporter({
      stderr: out as unknown as NodeJS.WriteStream,
      verbosity: "verbose",
      isTTY: false,
    });
    r.beginWalk();
    r.fileClassified(classification("Foo.nes", "nes", "nes", "filename"));
    r.fileClassified(classification("Bar.smc", "smc", "snes", "hash"));
    r.fileClassified(classification("Mystery.xyz", "xyz", null, "unidentified"));
    r.endWalk();

    const s = out.toString();
    expect(s).toContain("Foo.nes → Nintendo Entertainment System (filename)");
    expect(s).toContain("Bar.smc → Super Nintendo (hash)");
    expect(s).toContain("Mystery.xyz → unidentified (unidentified)");
  });

  test("quiet mode: emits no progress output but errors still go through", () => {
    const out = memStream();
    const r = new Reporter({
      stderr: out as unknown as NodeJS.WriteStream,
      verbosity: "quiet",
      isTTY: false,
    });
    r.startup("~/Roms", dbInfo({ status: "populated", totalEntries: 99 }));
    r.beginWalk();
    for (let i = 0; i < 50; i++) {
      r.fileClassified(classification(`g${i}.nes`, "nes", "nes", "filename"));
    }
    r.endWalk();
    r.phase("writing CATALOG.md");
    r.summary({
      totalScanned: 50,
      byHash: 0,
      byFilename: 50,
      byFolderHint: 0,
      unidentified: 0,
      mixed: 0,
      dbStatus: "populated",
      dbEntryCount: 99,
      warnings: 0,
    });
    expect(out.toString()).toBe("");

    r.error("kaboom");
    expect(out.toString()).toBe("error: kaboom\n");
  });

  test("populated DB banner includes entry count, file size and last-imported timestamp", () => {
    const populated = memStream();
    new Reporter({
      stderr: populated as unknown as NodeJS.WriteStream,
      isTTY: false,
    }).startup(
      "~/Roms",
      dbInfo({
        status: "populated",
        totalEntries: 1234,
        uniqueGames: 1100,
        fileSize: 65536,
        lastImportedAt: "2026-06-19T14:22:00Z",
      }),
    );
    const s = populated.toString();
    expect(s).toContain("hash database: 1,234 entries");
    expect(s).toContain("64.0 KB");
    expect(s).toContain("last imported 2026-06-19 14:22 UTC");

    const missing = memStream();
    new Reporter({
      stderr: missing as unknown as NodeJS.WriteStream,
      isTTY: false,
    }).startup("~/Roms", dbInfo({ status: "missing" }));
    expect(missing.toString()).toContain(
      "hash database: missing (using filename heuristics",
    );
  });

  test("empty library: endWalk emits 'no files found'", () => {
    const out = memStream();
    const r = new Reporter({
      stderr: out as unknown as NodeJS.WriteStream,
      verbosity: "default",
      isTTY: false,
    });
    r.beginWalk();
    r.endWalk();
    expect(out.toString()).toContain("no files found");
  });
});
