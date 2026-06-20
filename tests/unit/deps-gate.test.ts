import { describe, test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { Glob } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

const ALLOWED_RUNTIME_DEPS = new Set([
  "fast-xml-parser",
  "@msgpack/msgpack",
] as const);

describe("Constitution P4 — Minimal Dependencies (deps-gate)", () => {
  test("package.json dependencies contains exactly the allow-listed packages", async () => {
    const raw = await readFile(join(ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
    };
    const declared = new Set(Object.keys(pkg.dependencies ?? {}));
    expect(declared).toEqual(ALLOWED_RUNTIME_DEPS);
  });

  test("no src/ module imports a third-party package outside the allow-list", async () => {
    const glob = new Glob("**/*.ts");
    const offending: { file: string; line: string }[] = [];

    for await (const rel of glob.scan({ cwd: join(ROOT, "src") })) {
      const file = join(ROOT, "src", rel);
      const text = await readFile(file, "utf8");
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        // Match `import ... from "<source>"` and `import "<source>"`.
        const m = line.match(/^\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/);
        if (!m) continue;
        const source = m[1]!;
        // Allow:
        //   - relative imports (./..)
        //   - bare node: builtins
        //   - bare bun: builtins
        //   - "bun" itself (the runtime SDK)
        //   - allow-listed packages
        if (
          source.startsWith("./") ||
          source.startsWith("../") ||
          source.startsWith("node:") ||
          source.startsWith("bun:") ||
          source === "bun"
        ) {
          continue;
        }
        if (
        ALLOWED_RUNTIME_DEPS.has(
          source as "fast-xml-parser" | "@msgpack/msgpack",
        )
      ) {
        continue;
      }
        offending.push({ file: rel, line: line.trim() });
      }
    }

    if (offending.length > 0) {
      const detail = offending
        .map((o) => `  ${o.file}: ${o.line}`)
        .join("\n");
      throw new Error(
        `Found ${offending.length} disallowed third-party import(s) — ` +
          `Constitution P4 forbids new runtime deps without an explicit ` +
          `justification:\n${detail}`,
      );
    }
    expect(offending.length).toBe(0);
  });
});
