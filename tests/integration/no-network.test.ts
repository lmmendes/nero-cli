import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, cp, rm, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runScan } from "../../src/cli/scan.ts";
import { runDbSync } from "../../src/cli/db.ts";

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

const NETWORK_GLOBALS: readonly (keyof typeof globalThis)[] = ["fetch"];

describe("nero scan — zero outbound network (FR-009 / SC-006)", () => {
  const originals = new Map<string, unknown>();

  beforeAll(() => {
    for (const name of NETWORK_GLOBALS) {
      originals.set(name as string, globalThis[name]);
      (globalThis as unknown as Record<string, unknown>)[name as string] =
        ((..._args: unknown[]) => {
          throw new Error(
            `scan must not access network primitive '${String(name)}' (FR-009 / SC-006)`,
          );
        });
    }
  });

  afterAll(() => {
    for (const [name, original] of originals) {
      (globalThis as unknown as Record<string, unknown>)[name] =
        original as unknown;
    }
  });

  test("scans a real fixture library without touching globalThis.fetch", async () => {
    const src = join(import.meta.dir, "..", "fixtures", "library-mixed");
    const dest = await mkdtemp(join(tmpdir(), "nero-no-network-"));
    try {
      await cp(src, dest, { recursive: true });
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runScan([dest], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });
      expect(code).toBe(0);
      const md = await readFile(join(dest, "CATALOG.md"), "utf8");
      expect(md).toContain("# Library catalog");
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  test("'db sync --list-sources' makes zero outbound network requests (FR-013)", async () => {
    const dest = await mkdtemp(join(tmpdir(), "nero-no-network-list-"));
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runDbSync(["--list-sources"], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: join(dest, "hashes.db"),
        cacheDir: join(dest, "dats"),
        lockPath: join(dest, "db-sync.lock"),
      });
      expect(code).toBe(0);
      // The DB file must not exist — --list-sources never opens it.
      let dbExists = true;
      try {
        await stat(join(dest, "hashes.db"));
      } catch {
        dbExists = false;
      }
      expect(dbExists).toBe(false);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});
