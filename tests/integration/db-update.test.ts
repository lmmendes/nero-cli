import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runDbUpdate } from "../../src/cli/db.ts";
import { runScan } from "../../src/cli/scan.ts";
import { computeHashesOfBytes } from "../../src/util/hash.ts";

interface MemStream {
  readonly fd: number;
  readonly write: (chunk: string) => boolean;
  readonly toString: () => string;
}

function memStream(fd: number): MemStream {
  const chunks: string[] = [];
  return {
    fd,
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    toString() {
      return chunks.join("");
    },
  };
}

async function ws() {
  const dir = await mkdtemp(join(tmpdir(), "nero-dbup-"));
  return {
    dir,
    dbPath: join(dir, "hashes.db"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function fileSha256(path: string): Promise<string> {
  const bytes = await Bun.file(path).arrayBuffer();
  const h = new Bun.CryptoHasher("sha256");
  h.update(new Uint8Array(bytes));
  return h.digest("hex") as string;
}

describe("nero db update integration", () => {
  test("imports a local DAT and reports counts (Quickstart Scenario 3)", async () => {
    const w = await ws();
    try {
      const datSrc = join(import.meta.dir, "..", "fixtures", "dats", "nointro-mini.dat");
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbUpdate(["--from", datSrc], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(code).toBe(0);
      expect(stdout.toString()).toMatch(
        /^imported 2 entries from nes \(db now contains 2 entries\)\n$/,
      );
      const info = await stat(w.dbPath);
      expect(info.size).toBeGreaterThan(0);
    } finally {
      await w.cleanup();
    }
  });

  test("malformed DAT fails with exit 2 and DB checksum is preserved (Quickstart Scenario 5, FR-018)", async () => {
    const w = await ws();
    try {
      // First, populate the DB successfully so we have a "previous state".
      const goodDat = join(import.meta.dir, "..", "fixtures", "dats", "nointro-mini.dat");
      const okStdout = memStream(1);
      const okStderr = memStream(2);
      const okCode = await runDbUpdate(["--from", goodDat], {
        stdout: okStdout as unknown as NodeJS.WriteStream,
        stderr: okStderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(okCode).toBe(0);
      const before = await fileSha256(w.dbPath);

      // Now try to import a malformed DAT and assert the file is unchanged.
      const badDat = join(import.meta.dir, "..", "fixtures", "dats", "malformed.dat");
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbUpdate(["--from", badDat], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(code).toBe(2);
      expect(stderr.toString()).toMatch(/failed to parse DAT/);

      const after = await fileSha256(w.dbPath);
      expect(after).toBe(before);
    } finally {
      await w.cleanup();
    }
  });

  test("after db update, scan emits the canonical title for matched hashes (US1 acceptance #2)", async () => {
    const w = await ws();
    try {
      // Build a tiny library with one file we control bytes for.
      const libRoot = await mkdtemp(join(tmpdir(), "nero-canon-lib-"));
      const fileBytes = new TextEncoder().encode("CANONICAL-MATCH-TEST-CONTENT");
      const filePath = join(libRoot, "Anything.nes");
      await writeFile(filePath, fileBytes);
      const hashes = computeHashesOfBytes(fileBytes);

      // Generate a DAT that targets this file's hashes and gives it a canonical title.
      const dat = `<?xml version="1.0"?>
<datafile>
  <header><name>nes</name></header>
  <game name="Canonical Game (USA)">
    <rom sha1="${hashes.sha1}" md5="${hashes.md5}" crc="${hashes.crc32}"/>
  </game>
</datafile>`;
      const datPath = join(w.dir, "canonical.dat");
      await writeFile(datPath, dat);

      // Import the DAT.
      const upStdout = memStream(1);
      const upStderr = memStream(2);
      const upCode = await runDbUpdate(["--from", datPath], {
        stdout: upStdout as unknown as NodeJS.WriteStream,
        stderr: upStderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(upCode).toBe(0);

      // Scan the library, pointing at the populated DB.
      const scanStdout = memStream(1);
      const scanStderr = memStream(2);
      const scanCode = await runScan([libRoot], {
        stdout: scanStdout as unknown as NodeJS.WriteStream,
        stderr: scanStderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(scanCode).toBe(0);

      const md = await readFile(join(libRoot, "CATALOG.md"), "utf8");
      expect(md).toContain("## Nintendo Entertainment System");
      expect(md).toContain("- Canonical Game (USA)");
      expect(md).toContain("Identified by hash: 1");

      await rm(libRoot, { recursive: true, force: true });
    } finally {
      await w.cleanup();
    }
  });

  test("--from required: missing flag is a fatal error", async () => {
    const w = await ws();
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbUpdate([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: w.dbPath,
      });
      expect(code).toBe(2);
      expect(stderr.toString()).toMatch(/--from .* is required/);
    } finally {
      await w.cleanup();
    }
  });
});
