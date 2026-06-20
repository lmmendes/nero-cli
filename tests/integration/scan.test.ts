import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, cp, rm, readdir, readFile, stat } from "node:fs/promises";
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
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    toString() {
      return chunks.join("");
    },
  };
}

async function copyFixture(name: string): Promise<string> {
  const src = join(import.meta.dir, "..", "fixtures", name);
  const dest = await mkdtemp(join(tmpdir(), `nero-${name}-`));
  await cp(src, dest, { recursive: true });
  return dest;
}

async function listFiles(root: string, exclude: string[] = []): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile() && !exclude.includes(entry.name)) {
        out.push(path);
      }
    }
  }
  await walk(root);
  return out.sort();
}

async function fileSha256(path: string): Promise<string> {
  const data = await Bun.file(path).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(data));
  return hasher.digest("hex") as string;
}

describe("nero scan integration", () => {
  let originalFetch: typeof fetch;

  beforeAll(() => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = ((..._args: unknown[]) => {
      throw new Error("scan must not call fetch (FR-009 / SC-006)");
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test("scans the mixed library, writes CATALOG.md, leaves user files untouched", async () => {
    const root = await copyFixture("library-mixed");
    try {
      const before = await listFiles(root, ["CATALOG.md"]);
      const beforeChecksums = await Promise.all(
        before.map(async (p) => [p, await fileSha256(p)] as const),
      );

      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runScan([root], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });

      expect(code).toBe(0);
      expect(stdout.toString()).toMatch(/^wrote catalog: .*CATALOG\.md\n$/);
      const stderrOut = stderr.toString();
      expect(stderrOut).toContain("scanning ");
      expect(stderrOut).toContain("hash database:");
      expect(stderrOut).toContain("walking & classifying...");
      expect(stderrOut).toContain("detecting mixed placements (1 found)");
      expect(stderrOut).toContain("writing CATALOG.md");
      expect(stderrOut).toContain("summary:");

      const catalogPath = join(root, "CATALOG.md");
      const cat = await stat(catalogPath);
      expect(cat.isFile()).toBe(true);

      const md = await readFile(catalogPath, "utf8");
      expect(md).toContain("# Library catalog");
      expect(md).toContain("## Nintendo Entertainment System");
      expect(md).toContain("## Super Nintendo");
      expect(md).toContain("## Game Boy");
      expect(md).toContain("## Game Boy Advance");
      expect(md).toContain("## Mega Drive / Genesis");
      expect(md).toContain("## PlayStation");
      expect(md).toContain("## Unidentified");
      expect(md).toContain("`Mystery.xyz`");

      const after = await listFiles(root, ["CATALOG.md"]);
      expect(after).toEqual(before);

      for (const [path, sha] of beforeChecksums) {
        expect(await fileSha256(path)).toBe(sha);
      }

      // US2: Mixed Placements section must list the deliberate misplacement.
      expect(md).toContain("## Mixed Placements");
      expect(md).toContain("`NES/Misplaced.smc`");
      expect(md).toContain("**Super Nintendo**");
      expect(md).toContain("**Nintendo Entertainment System**");
      expect(md).toMatch(/Mixed placements: 1/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("scans an empty library and reports zero scanned", async () => {
    const root = await copyFixture("library-empty");
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runScan([root], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });
      expect(code).toBe(0);
      expect(stderr.toString()).toContain("no files found");

      const md = await readFile(join(root, "CATALOG.md"), "utf8");
      expect(md).toContain("Total files scanned: 0");
      expect(md).not.toContain("## Unidentified");
      expect(md).not.toContain("## Mixed Placements");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("missing folder is a fatal error with non-zero exit", async () => {
    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runScan(["/this/path/does/not/exist/nero-test"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
    });
    expect(code).toBe(2);
    expect(stderr.toString()).toMatch(/library root does not exist/);
    expect(stdout.toString()).toBe("");
  });

  test("--quiet suppresses progress output but still writes the catalog and stdout path", async () => {
    const root = await copyFixture("library-mixed");
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runScan([root, "--quiet"], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });
      expect(code).toBe(0);
      expect(stdout.toString()).toMatch(/^wrote catalog: .*CATALOG\.md\n$/);
      expect(stderr.toString()).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("--verbose emits a per-file classification line", async () => {
    const root = await copyFixture("library-mixed");
    try {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const code = await runScan([root, "--verbose"], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      });
      expect(code).toBe(0);
      const s = stderr.toString();
      expect(s).toMatch(/Alpha\.nes → Nintendo Entertainment System \(filename\)/);
      expect(s).toMatch(/Beta\.smc → Super Nintendo \(filename\)/);
      expect(s).toMatch(/Mystery\.xyz → unidentified \(unidentified\)/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("--verbose and --quiet are mutually exclusive", async () => {
    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runScan(["/tmp", "--verbose", "--quiet"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
    });
    expect(code).toBe(2);
    expect(stderr.toString()).toContain(
      "--verbose and --quiet are mutually exclusive",
    );
  });
});
