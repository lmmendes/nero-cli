import { describe, test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runScan } from "../../src/cli/scan.ts";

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

const ENABLED = process.env["NERO_PERF"] === "1";

describe.skipIf(!ENABLED)("nero scan — performance (SC-001)", () => {
  test("scans 1000 files in under 30 seconds", async () => {
    const root = await mkdtemp(join(tmpdir(), "nero-perf-"));
    try {
      const ROM_BUCKETS = ["nes", "smc", "gb", "gba", "md", "iso"] as const;
      for (let i = 0; i < 1000; i++) {
        const ext = ROM_BUCKETS[i % ROM_BUCKETS.length]!;
        const subdir = i % 5 === 0 ? "subdir-" + (i % 17) : "";
        const dir = subdir ? join(root, subdir) : root;
        if (subdir) await mkdir(dir, { recursive: true });
        const path = join(dir, `Game${i}.${ext}`);
        await writeFile(path, `PERF-CONTENT-${i}`);
      }

      const stdout = memStream(1);
      const stderr = memStream(2);
      const start = performance.now();
      const code = await runScan([root], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });
      const elapsedMs = performance.now() - start;
      expect(code).toBe(0);
      expect(elapsedMs).toBeLessThan(30_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
