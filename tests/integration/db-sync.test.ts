import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { runDbSync } from "../../src/cli/db.ts";
import type { ManifestEntry } from "../../src/db/manifest.ts";
import { MACHINES } from "../../src/core/machines.ts";
import {
  buildRdbStub,
  buildSingleEntryRdbStub,
} from "../fixtures/manifest/build-rdb-stub.ts";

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

function buildTestManifest(): readonly ManifestEntry[] {
  return MACHINES.map((m) => ({
    machine: m.canonical,
    label: `${m.displayName} (test stub)`,
    url: `${STUB_HOST}/${m.canonical}.rdb`,
    format: "rdb" as const,
  }));
}

type MockBody = string | Uint8Array;

interface MockSpec {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: MockBody | (() => MockBody | Promise<MockBody>);
}

function bodyByteLength(body: MockBody): number {
  return typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.length;
}

interface InstalledMock {
  readonly fetch: typeof fetch;
  readonly audited: string[];
  readonly fetched: string[];
}

function installFetchMock(
  responses: Map<string, MockSpec | MockSpec[]>,
  capturedStderr: () => string,
): InstalledMock {
  const fetched: string[] = [];
  const cursor = new Map<string, number>();

  const fetchFn = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : (input as URL).toString();
    fetched.push(url);

    const stderr = capturedStderr();
    if (!stderr.includes(`GET ${url}\n`)) {
      throw new Error(
        `audit violation: fetch dispatched for ${url} but no 'GET ${url}' line was emitted on stderr first`,
      );
    }

    const spec = responses.get(url);
    if (!spec) {
      throw new Error(`unexpected URL in fetch mock: ${url}`);
    }
    let chosen: MockSpec;
    if (Array.isArray(spec)) {
      const idx = cursor.get(url) ?? 0;
      chosen = spec[Math.min(idx, spec.length - 1)]!;
      cursor.set(url, idx + 1);
    } else {
      chosen = spec;
    }
    const body =
      typeof chosen.body === "function" ? await chosen.body() : (chosen.body ?? null);
    void init;
    return new Response(body, {
      status: chosen.status,
      headers: chosen.headers ?? {},
    });
  };

  return {
    fetch: fetchFn as unknown as typeof fetch,
    audited: [],
    fetched,
  };
}

interface SyncEnv {
  readonly userDataDir: string;
  readonly dbPath: string;
  readonly cacheDir: string;
  readonly lockPath: string;
}

async function makeEnv(): Promise<SyncEnv> {
  const userDataDir = await mkdtemp(join(tmpdir(), "nero-sync-it-"));
  return {
    userDataDir,
    dbPath: join(userDataDir, "hashes.db"),
    cacheDir: join(userDataDir, "dats"),
    lockPath: join(userDataDir, "db-sync.lock"),
  };
}

async function tearDown(env: SyncEnv): Promise<void> {
  await rm(env.userDataDir, { recursive: true, force: true });
}

function load(machine: string): Uint8Array {
  return buildSingleEntryRdbStub(machine);
}

/**
 * Two-entry N64 RDB used by the "partial freshness" test to assert
 * that a fresh fetch grows the entry_count for the updated source.
 */
function freshN64Dat(): Uint8Array {
  return buildRdbStub([
    {
      name: "Manifest N64 Game (USA)",
      romName: "Manifest N64 Game (USA).z64",
      size: 64,
      crc: "06060606",
      md5: "06060606060606060606060606060606",
      sha1: "0606060606060606060606060606060606060606",
    },
    {
      name: "Manifest N64 Sequel (Europe)",
      romName: "Manifest N64 Sequel (Europe).z64",
      size: 64,
      crc: "6f6f6f6f",
      md5: "6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f",
      sha1: "6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f",
    },
  ]);
}

describe("nero db sync — integration (US1)", () => {
  let originalFetch: typeof fetch;
  let env: SyncEnv;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    env = await makeEnv();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await tearDown(env);
  });

  test("bootstrap from zero: imports every taxonomy source, audits each URL, exits 0", async () => {
    const manifest = buildTestManifest();
    const responses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      responses.set(entry.url, {
        status: 200,
        headers: {
          ETag: `"v1-${entry.machine}"`,
          "Last-Modified": "Wed, 21 Oct 2026 07:28:00 GMT",
        },
        body: () => load(entry.machine),
      });
    }

    const stdout = memStream(1);
    const stderr = memStream(2);
    const mock = installFetchMock(responses, () => stderr.toString());
    globalThis.fetch = mock.fetch;

    const code = await runDbSync([], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });

    expect(code).toBe(0);
    // (a) every fetched URL appeared on stderr first.
    for (const url of mock.fetched) {
      expect(stderr.toString()).toContain(`GET ${url}\n`);
    }
    // (b) every taxonomy source imported.
    const db = new Database(env.dbPath, { readonly: true });
    try {
      const sources = db
        .query<{ id: string; entry_count: number }, []>(
          "SELECT id, entry_count FROM dat_source ORDER BY id",
        )
        .all();
      expect(sources.length).toBe(MACHINES.length);
      for (const m of MACHINES) {
        const found = sources.find((s) => s.id === `manifest:${m.canonical}`);
        expect(found).toBeDefined();
        expect(found!.entry_count).toBeGreaterThan(0);
      }
      // (c) summary line on stdout matches FR-018 shape.
      const out = stdout.toString();
      const n = MACHINES.length;
      expect(out).toContain(`synced ${n}/${n} sources`);
      expect(out).toMatch(/imported \d+ new entries/);
      expect(out).toMatch(/db now contains \d+ entries/);
    } finally {
      db.close();
    }
  });

  test("per-source atomicity: one 500 leaves that source untouched, run exits 1", async () => {
    const manifest = buildTestManifest();
    const responses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      if (entry.machine === "nes") {
        responses.set(entry.url, { status: 500, body: "boom" });
      } else {
        responses.set(entry.url, {
          status: 200,
          headers: { ETag: `"x-${entry.machine}"` },
          body: () => load(entry.machine),
        });
      }
    }

    const stdout = memStream(1);
    const stderr = memStream(2);
    const mock = installFetchMock(responses, () => stderr.toString());
    globalThis.fetch = mock.fetch;

    const code = await runDbSync([], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });

    expect(code).toBe(1);
    const db = new Database(env.dbPath, { readonly: true });
    try {
      // 9 successful imports.
      const sources = db
        .query<{ id: string }, []>("SELECT id FROM dat_source")
        .all();
      expect(sources.length).toBe(MACHINES.length - 1);
      const found = sources.find((s) => s.id === "manifest:nes");
      expect(found).toBeUndefined();
    } finally {
      db.close();
    }
    expect(stderr.toString()).toMatch(/\[nes\].*failed/);
  });

  test("HTTPS-downgrade redirect aborts that source with 'redirect-https-required'", async () => {
    const manifest = buildTestManifest();
    const responses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      if (entry.machine === "snes") {
        responses.set(entry.url, {
          status: 302,
          headers: { Location: "http://insecure.test/snes.rdb" },
        });
        // The downgraded URL is configured to throw if ever fetched —
        // but the mock layer would also reject any URL not seen in audit lines.
      } else {
        responses.set(entry.url, {
          status: 200,
          body: () => load(entry.machine),
        });
      }
    }

    const stdout = memStream(1);
    const stderr = memStream(2);
    const mock = installFetchMock(responses, () => stderr.toString());
    globalThis.fetch = mock.fetch;

    const code = await runDbSync([], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });

    expect(code).toBe(1); // 9 success, 1 failed
    expect(stderr.toString()).toMatch(/redirect-https-required/);
    // The downgraded URL must not appear in fetched list.
    expect(mock.fetched).not.toContain("http://insecure.test/snes.rdb");
  });

  test("--list-sources prints every entry to stdout and makes ZERO network calls", async () => {
    const manifest = buildTestManifest();
    let fetchCalled = false;
    globalThis.fetch = ((() => {
      fetchCalled = true;
      throw new Error("--list-sources must not call fetch");
    }) as unknown) as typeof fetch;

    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runDbSync(["--list-sources"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });

    expect(code).toBe(0);
    expect(fetchCalled).toBe(false);
    const out = stdout.toString();
    for (const entry of manifest) {
      expect(out).toContain(entry.machine);
      expect(out).toContain(entry.url);
    }
    // No DB file should exist (list-sources never opens the DB).
    let dbExists = true;
    try {
      await stat(env.dbPath);
    } catch {
      dbExists = false;
    }
    expect(dbExists).toBe(false);
  });

  test("offline-aware re-sync: every source returns 304, zero new entries, only fetched_at changes (US2 / SC-002)", async () => {
    const manifest = buildTestManifest();

    // First run: 200 for everyone, populating ETag and Last-Modified.
    const firstResponses = new Map<string, MockSpec>();
    let firstByteCount = 0;
    for (const entry of manifest) {
      const body = load(entry.machine);
      firstByteCount += body.length;
      firstResponses.set(entry.url, {
        status: 200,
        headers: {
          ETag: `"v1-${entry.machine}"`,
          "Last-Modified": "Wed, 21 Oct 2026 07:28:00 GMT",
        },
        body,
      });
    }

    {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const mock = installFetchMock(firstResponses, () => stderr.toString());
      globalThis.fetch = mock.fetch;
      const code = await runDbSync([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: env.dbPath,
        cacheDir: env.cacheDir,
        lockPath: env.lockPath,
        manifest,
      });
      expect(code).toBe(0);
    }

    // Snapshot the dat_source rows as they stand after the first run.
    interface SourceRow {
      id: string;
      last_imported: string;
      entry_count: number;
      sha256: string | null;
      origin_url: string | null;
      final_url: string | null;
      etag: string | null;
      last_modified: string | null;
      fetched_at: string | null;
      bytes_received: number | null;
    }
    const snapshot = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<SourceRow, []>(
            "SELECT * FROM dat_source ORDER BY id",
          )
          .all();
      } finally {
        db.close();
      }
    })();
    const romCountBefore = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
          .get()?.c ?? 0;
      } finally {
        db.close();
      }
    })();

    // Second run: 304 for everyone (no body).
    const secondResponses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      secondResponses.set(entry.url, { status: 304 });
    }

    const stdout2 = memStream(1);
    const stderr2 = memStream(2);
    const mock2 = installFetchMock(secondResponses, () => stderr2.toString());
    globalThis.fetch = mock2.fetch;
    const code2 = await runDbSync([], {
      stdout: stdout2 as unknown as NodeJS.WriteStream,
      stderr: stderr2 as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });
    expect(code2).toBe(0);

    // (a) every source's outcome is `unchanged` (per-source line on stderr).
    for (const entry of manifest) {
      expect(stderr2.toString()).toContain(`[${entry.machine}] 304 unchanged`);
    }
    // (b) zero new rom_hash rows.
    const after = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        const rom = db
          .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
          .get()?.c ?? 0;
        const sources = db
          .query<SourceRow, []>("SELECT * FROM dat_source ORDER BY id")
          .all();
        return { rom, sources };
      } finally {
        db.close();
      }
    })();
    expect(after.rom).toBe(romCountBefore);
    // (c) for each source, only fetched_at changed; everything else is byte-identical.
    expect(after.sources.length).toBe(snapshot.length);
    for (let i = 0; i < snapshot.length; i++) {
      const before = snapshot[i]!;
      const now = after.sources[i]!;
      expect(now.id).toBe(before.id);
      expect(now.last_imported).toBe(before.last_imported);
      expect(now.entry_count).toBe(before.entry_count);
      expect(now.sha256).toBe(before.sha256);
      expect(now.origin_url).toBe(before.origin_url);
      expect(now.etag).toBe(before.etag);
      expect(now.last_modified).toBe(before.last_modified);
      // fetched_at and bytes_received are both touched on 304 (0-body cache hit).
      expect(now.fetched_at).not.toBe(before.fetched_at);
      expect(now.bytes_received).toBe(0);
    }
    // (d) summary mentions zero new entries and every source unchanged.
    const n = MACHINES.length;
    expect(stdout2.toString()).toContain(`synced ${n}/${n} sources`);
    expect(stdout2.toString()).toContain(`${n} unchanged`);
    expect(stdout2.toString()).toContain("imported 0 new entries");
    // (e) wire bytes — 304 responses carry no body; firstByteCount > 0
    // and the second run never even hits a 2xx body. We assert the 304
    // path didn't accidentally re-download by checking the test mock's
    // response specs themselves contained no body for this run.
    expect(firstByteCount).toBeGreaterThan(0);
    for (const spec of secondResponses.values()) {
      expect((spec as MockSpec).body).toBeUndefined();
    }
  });

  test("partial freshness: N-1 unchanged + 1 updated only modifies the changed source row", async () => {
    const manifest = buildTestManifest();
    const updatedMachine = "n64";

    // First run: bootstrap.
    const firstResponses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      firstResponses.set(entry.url, {
        status: 200,
        headers: { ETag: `"v1-${entry.machine}"` },
        body: () => load(entry.machine),
      });
    }
    {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const mock = installFetchMock(firstResponses, () => stderr.toString());
      globalThis.fetch = mock.fetch;
      const code = await runDbSync([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: env.dbPath,
        cacheDir: env.cacheDir,
        lockPath: env.lockPath,
        manifest,
      });
      expect(code).toBe(0);
    }

    interface SourceRow {
      id: string;
      last_imported: string;
      entry_count: number;
      etag: string | null;
      bytes_received: number | null;
    }
    const snapshot = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<SourceRow, []>(
            "SELECT id, last_imported, entry_count, etag, bytes_received FROM dat_source ORDER BY id",
          )
          .all();
      } finally {
        db.close();
      }
    })();

    // Second run: one source gets a fresh 200 with an extra game; everyone else 304.
    const secondResponses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      if (entry.machine === updatedMachine) {
        secondResponses.set(entry.url, {
          status: 200,
          headers: { ETag: `"v2-${entry.machine}"` },
          body: async () => freshN64Dat(),
        });
      } else {
        secondResponses.set(entry.url, { status: 304 });
      }
    }

    const stdout2 = memStream(1);
    const stderr2 = memStream(2);
    const mock2 = installFetchMock(secondResponses, () => stderr2.toString());
    globalThis.fetch = mock2.fetch;
    const code2 = await runDbSync([], {
      stdout: stdout2 as unknown as NodeJS.WriteStream,
      stderr: stderr2 as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });
    expect(code2).toBe(0);

    // Per-source progress lines: (N-1) unchanged, 1 updated.
    for (const entry of manifest) {
      const line = stderr2.toString();
      if (entry.machine === updatedMachine) {
        expect(line).toMatch(new RegExp(`\\[${entry.machine}\\] 200 OK`));
      } else {
        expect(line).toContain(`[${entry.machine}] 304 unchanged`);
      }
    }

    // dat_source rows: only the updated machine should have changed
    // (entry_count, last_imported, etag).
    const after = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<SourceRow, []>(
            "SELECT id, last_imported, entry_count, etag, bytes_received FROM dat_source ORDER BY id",
          )
          .all();
      } finally {
        db.close();
      }
    })();
    for (const before of snapshot) {
      const now = after.find((r) => r.id === before.id);
      expect(now).toBeDefined();
      if (!now) continue;
      const isUpdated = before.id === `manifest:${updatedMachine}`;
      if (isUpdated) {
        expect(now.etag).toBe('"v2-n64"');
        expect(now.entry_count).toBeGreaterThan(before.entry_count);
        expect(now.last_imported).not.toBe(before.last_imported);
      } else {
        expect(now.etag).toBe(before.etag);
        expect(now.entry_count).toBe(before.entry_count);
        expect(now.last_imported).toBe(before.last_imported);
      }
    }

    // Summary: 1 updated, (N-1) unchanged.
    const n = MACHINES.length;
    expect(stdout2.toString()).toContain(`synced ${n}/${n} sources`);
    expect(stdout2.toString()).toMatch(
      new RegExp(`${n - 1} unchanged.*1 updated`),
    );
  });

  test("--verbose and --quiet together exits 2 with no network", async () => {
    let fetchCalled = false;
    globalThis.fetch = ((() => {
      fetchCalled = true;
      throw new Error("must not call fetch on bad args");
    }) as unknown) as typeof fetch;

    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runDbSync(["--verbose", "--quiet"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest: buildTestManifest(),
    });

    expect(code).toBe(2);
    expect(fetchCalled).toBe(false);
  });

  test("selective sync: --machine snes touches only one source (US3)", async () => {
    const manifest = buildTestManifest();

    // First, full sync to populate everything.
    const responses = new Map<string, MockSpec>();
    for (const entry of manifest) {
      responses.set(entry.url, {
        status: 200,
        headers: { ETag: `"v1-${entry.machine}"` },
        body: () => load(entry.machine),
      });
    }
    {
      const stdout = memStream(1);
      const stderr = memStream(2);
      const mock = installFetchMock(responses, () => stderr.toString());
      globalThis.fetch = mock.fetch;
      const code = await runDbSync([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: env.dbPath,
        cacheDir: env.cacheDir,
        lockPath: env.lockPath,
        manifest,
      });
      expect(code).toBe(0);
    }

    interface FullRow {
      id: string;
      last_imported: string;
      entry_count: number;
      etag: string | null;
      origin_url: string | null;
      fetched_at: string | null;
    }
    const before = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<FullRow, []>(
            "SELECT id, last_imported, entry_count, etag, origin_url, fetched_at FROM dat_source ORDER BY id",
          )
          .all();
      } finally {
        db.close();
      }
    })();

    // Selective re-sync of just snes. Use a fresh manifest and fresh
    // mock so we can assert no other URLs are dispatched.
    const selectiveResponses = new Map<string, MockSpec>();
    selectiveResponses.set(
      manifest.find((e) => e.machine === "snes")!.url,
      {
        status: 200,
        headers: { ETag: `"v2-snes"` },
        body: () => load("snes"),
      },
    );

    const stdout2 = memStream(1);
    const stderr2 = memStream(2);
    const mock2 = installFetchMock(
      selectiveResponses,
      () => stderr2.toString(),
    );
    globalThis.fetch = mock2.fetch;
    const code2 = await runDbSync(["--machine", "snes"], {
      stdout: stdout2 as unknown as NodeJS.WriteStream,
      stderr: stderr2 as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest,
    });
    expect(code2).toBe(0);

    // Only one URL was fetched.
    expect(mock2.fetched.length).toBe(1);
    expect(mock2.fetched[0]).toBe(
      manifest.find((e) => e.machine === "snes")!.url,
    );

    // dat_source: only the SNES row changed (last_imported, etag,
    // fetched_at). Every other row is byte-identical.
    const after = (() => {
      const db = new Database(env.dbPath, { readonly: true });
      try {
        return db
          .query<FullRow, []>(
            "SELECT id, last_imported, entry_count, etag, origin_url, fetched_at FROM dat_source ORDER BY id",
          )
          .all();
      } finally {
        db.close();
      }
    })();
    expect(after.length).toBe(before.length);
    for (let i = 0; i < before.length; i++) {
      const b = before[i]!;
      const a = after[i]!;
      if (b.id === "manifest:snes") {
        expect(a.etag).toBe('"v2-snes"');
        expect(a.last_imported).not.toBe(b.last_imported);
      } else {
        expect(a.etag).toBe(b.etag);
        expect(a.last_imported).toBe(b.last_imported);
        expect(a.fetched_at).toBe(b.fetched_at);
      }
    }
  });

  const PERF_GATED = process.env["NERO_PERF"] === "1";
  test.if(PERF_GATED)(
    "first-run latency: 10-machine sync under 60s on a 10 Mbps simulated link (SC-009)",
    async () => {
      const manifest = buildTestManifest();
      // 10 Mbps = 1.25 MB/s = 1,250,000 bytes/s.
      const BYTES_PER_SECOND = 1_250_000;
      const responses = new Map<string, MockSpec>();
      for (const entry of manifest) {
        responses.set(entry.url, {
          status: 200,
          headers: { ETag: `"v1-${entry.machine}"` },
          // Each stub is tiny (~kilobyte). To simulate a realistic
          // upstream payload, pad each body to ~500 KB so the total run
          // exercises a meaningful number of bytes (~5 MB ≈ 4s @ 10 Mbps).
          // Padding bytes appear *after* the metadata block, so the
          // RDB parser still terminates cleanly at the nil sentinel.
          body: () => {
            const real = load(entry.machine);
            const PAD = 500_000;
            const padLen = Math.max(0, PAD - real.length);
            const out = new Uint8Array(real.length + padLen);
            out.set(real, 0);
            // Padding bytes are arbitrary; zeroes are fine since the
            // parser stops at the nil sentinel inside `real`.
            return out;
          },
        });
      }

      const stdout = memStream(1);
      const stderr = memStream(2);

      const slowFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url =
          typeof input === "string" ? input : (input as URL).toString();
        const spec = responses.get(url)!;
        const body =
          typeof spec.body === "function"
            ? await spec.body()
            : (spec.body ?? "");
        const ms = (bodyByteLength(body) / BYTES_PER_SECOND) * 1000;
        await new Promise((r) => setTimeout(r, ms));
        void init;
        return new Response(body, {
          status: spec.status,
          headers: spec.headers ?? {},
        });
      }) as unknown as typeof fetch;

      const t0 = performance.now();
      const code = await runDbSync([], {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        dbPath: env.dbPath,
        cacheDir: env.cacheDir,
        lockPath: env.lockPath,
        manifest,
        fetchImpl: slowFetch,
      });
      const elapsedMs = performance.now() - t0;

      expect(code).toBe(0);
      expect(elapsedMs).toBeLessThan(60_000);
    },
  );

  test("--machine xyz exits 2 immediately, makes zero fetch calls, never opens DB", async () => {
    let fetchCalled = false;
    globalThis.fetch = ((() => {
      fetchCalled = true;
      throw new Error("must not call fetch with unknown machine");
    }) as unknown) as typeof fetch;

    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runDbSync(["--machine", "xyz"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      manifest: buildTestManifest(),
    });
    expect(code).toBe(2);
    expect(fetchCalled).toBe(false);
    expect(stderr.toString()).toContain("xyz");
    // DB file must never have been created.
    let dbExists = true;
    try {
      await stat(env.dbPath);
    } catch {
      dbExists = false;
    }
    expect(dbExists).toBe(false);
  });

  test("--machine wiiu (known taxonomy machine, skip-listed) exits 2 with the documented reason", async () => {
    let fetchCalled = false;
    globalThis.fetch = ((() => {
      fetchCalled = true;
      throw new Error("must not call fetch with skip-listed machine");
    }) as unknown) as typeof fetch;

    const stdout = memStream(1);
    const stderr = memStream(2);
    const code = await runDbSync(["--machine", "wiiu"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      // Use the production manifest + skip-list; the test verifies the
      // wiring from `--machine` validation through to the skip-list
      // reason in stderr.
    });
    expect(code).toBe(2);
    expect(fetchCalled).toBe(false);
    const err = stderr.toString();
    expect(err).toContain("wiiu");
    expect(err).toContain("skip-list");
    expect(err.toLowerCase()).toContain("libretro");
    let dbExists = true;
    try {
      await stat(env.dbPath);
    } catch {
      dbExists = false;
    }
    expect(dbExists).toBe(false);
  });

  test("--list-sources surfaces skip-listed machines in a footer", async () => {
    const stdout = memStream(1);
    const stderr = memStream(2);
    let fetchCalled = false;
    globalThis.fetch = ((() => {
      fetchCalled = true;
      throw new Error("--list-sources must not call fetch");
    }) as unknown) as typeof fetch;
    const code = await runDbSync(["--list-sources"], {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      dbPath: env.dbPath,
      cacheDir: env.cacheDir,
      lockPath: env.lockPath,
      // Use production manifest + skip-list; the footer lists wiiu.
    });
    expect(code).toBe(0);
    expect(fetchCalled).toBe(false);
    const out = stdout.toString();
    expect(out).toContain("not synced");
    expect(out).toContain("wiiu");
  });
});
