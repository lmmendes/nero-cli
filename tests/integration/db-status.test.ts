import { describe, test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runDbStatus, runDbUpdate } from "../../src/cli/db.ts";

interface MemStream {
  readonly fd: number;
  readonly write: (chunk: string) => boolean;
  readonly toString: () => string;
}
function memStream(fd: number): MemStream {
  const chunks: string[] = [];
  return {
    fd,
    write(c: string) {
      chunks.push(c);
      return true;
    },
    toString() {
      return chunks.join("");
    },
  };
}

async function ws() {
  const dir = await mkdtemp(join(tmpdir(), "nero-status-"));
  return {
    dir,
    dbPath: join(dir, "hashes.db"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("nero db status", () => {
  test("missing DB: prints status missing and a hint to run 'db update'", async () => {
    const w = await ws();
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbStatus([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(code).toBe(0);
      const s = stdout.toString();
      expect(s).toContain("hash database");
      expect(s).toContain(`path:           ${w.dbPath}`);
      expect(s).toContain("status:         missing");
      expect(s).toContain("size on disk:   0 B");
      expect(s).toContain("nero db update --from");
    } finally {
      await w.cleanup();
    }
  });

  test("populated DB after import: prints entry count, unique-game count, sources block", async () => {
    const w = await ws();
    try {
      const datSrc = join(
        import.meta.dir,
        "..",
        "fixtures",
        "dats",
        "nointro-mini.dat",
      );
      const upStdout = memStream(1);
      const upStderr = memStream(2);
      const upCode = await runDbUpdate(["--from", datSrc], {
        stdout: upStdout as unknown as NodeJS.WriteStream,
        stderr: upStderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(upCode).toBe(0);

      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbStatus([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(code).toBe(0);
      const s = stdout.toString();
      expect(s).toContain("status:         populated");
      expect(s).toContain("hash entries:   2");
      expect(s).toContain("unique games:   2");
      expect(s).toContain("last imported:");
      expect(s).toMatch(/sources \(1 DAT imported\):/);
      expect(s).toContain("- nes");
      expect(s).toContain("2 entries");
    } finally {
      await w.cleanup();
    }
  });

  test("--help prints status help and exits 0", async () => {
    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runDbStatus(["--help"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
    });
    expect(code).toBe(0);
    expect(stdout.toString()).toContain("nero db status");
    expect(stderr.toString()).toBe("");
  });
});
