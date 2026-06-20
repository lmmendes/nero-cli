import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { runDbSync } from "../../src/cli/db.ts";
import type { ManifestEntry } from "../../src/db/manifest.ts";
import { MACHINES } from "../../src/core/machines.ts";
import { buildSingleEntryRdbStub } from "../fixtures/manifest/build-rdb-stub.ts";

const STUB_HOST = "https://stub.test";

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

function buildManifest(): readonly ManifestEntry[] {
  return MACHINES.map((m) => ({
    machine: m.canonical,
    label: `${m.displayName} (test)`,
    url: `${STUB_HOST}/${m.canonical}.rdb`,
    format: "rdb" as const,
  }));
}

interface SyncEnv {
  readonly userDataDir: string;
  readonly dbPath: string;
  readonly cacheDir: string;
  readonly lockPath: string;
}

async function makeEnv(): Promise<SyncEnv> {
  const userDataDir = await mkdtemp(join(tmpdir(), "nero-lockit-"));
  return {
    userDataDir,
    dbPath: join(userDataDir, "hashes.db"),
    cacheDir: join(userDataDir, "dats"),
    lockPath: join(userDataDir, "db-sync.lock"),
  };
}

describe("nero db sync — concurrency safety (Quickstart S7 / SC-007)", () => {
  let originalFetch: typeof fetch;
  let env: SyncEnv;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    env = await makeEnv();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(env.userDataDir, { recursive: true, force: true });
  });

  test("two concurrent db-sync invocations: holder completes, runner-up exits 2 with lock contention", async () => {
    const manifest = buildManifest();
    const fixtures = new Map<string, Uint8Array>();
    for (const m of MACHINES) {
      fixtures.set(
        `${STUB_HOST}/${m.canonical}.rdb`,
        buildSingleEntryRdbStub(m.canonical),
      );
    }

    // Gate the holder's first fetch on a manual release so the runner-up
    // can observe the live lock.
    let releaseFirstHolderFetch!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseFirstHolderFetch = resolve;
    });
    let holderHasReachedFetch = false;
    const reachedFetch = new Promise<void>((resolve) => {
      const tick = () => {
        if (holderHasReachedFetch) resolve();
        else setTimeout(tick, 5);
      };
      tick();
    });

    let holderCallCount = 0;
    const holderFetch = (async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : (input as URL).toString();
      holderCallCount++;
      if (holderCallCount === 1) {
        holderHasReachedFetch = true;
        await holderGate;
      }
      const body = fixtures.get(url);
      if (!body) throw new Error(`unexpected url: ${url}`);
      return new Response(body, {
        status: 200,
        headers: { ETag: `"${url}"` },
      });
    }) as unknown as typeof fetch;

    const holderStdout = memStream(1);
    const holderStderr = memStream(2);
    const holderPromise = runDbSync([], {
      stdout: holderStdout as unknown as NodeJS.WriteStream,
      stderr: holderStderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
      fetchImpl: holderFetch,
    });

    // Wait for the holder to be parked in its first fetch (lock is taken).
    await reachedFetch;

    // Runner-up: same lock path, must exit 2 immediately.
    const runnerStdout = memStream(1);
    const runnerStderr = memStream(2);
    const runnerCode = await runDbSync([], {
      stdout: runnerStdout as unknown as NodeJS.WriteStream,
      stderr: runnerStderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
      fetchImpl: ((() => {
        throw new Error("runner-up must not fetch");
      }) as unknown) as typeof fetch,
    });

    expect(runnerCode).toBe(2);
    expect(runnerStderr.toString()).toMatch(/already running/);
    // The error mentions the holder PID (this same process while we're
    // running both inside one test process).
    expect(runnerStderr.toString()).toContain(String(process.pid));

    // Release the holder.
    releaseFirstHolderFetch();
    const holderCode = await holderPromise;
    expect(holderCode).toBe(0);

    // DB ended in a clean single-import state (10 sources).
    const db = new Database(env.dbPath, { readonly: true });
    try {
      const sources = db
        .query<{ id: string }, []>("SELECT id FROM dat_source")
        .all();
      expect(sources.length).toBe(MACHINES.length);
    } finally {
      db.close();
    }
  });
});
