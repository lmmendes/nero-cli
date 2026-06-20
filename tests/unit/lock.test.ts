import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSyncLock,
  releaseSyncLock,
  probePidLiveness,
  type AcquireResult,
} from "../../src/util/lock.ts";

interface KillFn {
  (pid: number, signal?: number | string): true;
}

function withPatchedKill<T>(
  fn: KillFn,
  cb: () => T | Promise<T>,
): Promise<T> {
  const original = process.kill;
  (process as { kill: KillFn }).kill = fn;
  return Promise.resolve(cb()).finally(() => {
    (process as unknown as { kill: typeof original }).kill = original;
  });
}

describe("PID lock helpers (FR-017 / SC-007)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nero-lock-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("acquireSyncLock writes <pid>\\t<iso>\\n and returns an acquired handle", async () => {
    const path = join(dir, "db-sync.lock");
    const result: AcquireResult = await acquireSyncLock(path);
    expect(result.kind).toBe("acquired");
    if (result.kind !== "acquired") return;

    const contents = await readFile(path, "utf8");
    const [pidStr, rest] = contents.split("\t");
    expect(Number(pidStr)).toBe(process.pid);
    expect(rest?.endsWith("\n")).toBe(true);
    // iso8601-ish: "YYYY-MM-DD..."
    expect(rest?.startsWith(String(new Date().getUTCFullYear()))).toBe(true);
  });

  test("a second acquire while a live PID holds the lock returns 'lock-contention'", async () => {
    const path = join(dir, "db-sync.lock");
    const first = await acquireSyncLock(path);
    expect(first.kind).toBe("acquired");

    // Patch process.kill to simulate the holder being alive (no throw on signal=0).
    const second = await withPatchedKill(() => true, () =>
      acquireSyncLock(path),
    );
    expect(second.kind).toBe("contention");
    if (second.kind === "contention") {
      expect(second.holderPid).toBe(process.pid);
      expect(second.liveness).toBe("alive");
    }
  });

  test("a stale-PID lock is replaced (acquire succeeds after cleanup)", async () => {
    const path = join(dir, "db-sync.lock");
    // Write a fake stale lock for a PID that doesn't exist.
    await writeFile(
      path,
      `999999\t${new Date().toISOString()}\n`,
      { encoding: "utf8" },
    );

    const result = await withPatchedKill(
      () => {
        const e = new Error("no such process");
        (e as Error & { code?: string }).code = "ESRCH";
        throw e;
      },
      () => acquireSyncLock(path),
    );

    expect(result.kind).toBe("acquired");
    const contents = await readFile(path, "utf8");
    expect(contents.split("\t")[0]).toBe(String(process.pid));
  });

  test("EPERM is treated as 'alive' and the lock is refused", async () => {
    const path = join(dir, "db-sync.lock");
    await writeFile(
      path,
      `1\t${new Date().toISOString()}\n`,
      { encoding: "utf8" },
    );

    const result = await withPatchedKill(
      () => {
        const e = new Error("operation not permitted");
        (e as Error & { code?: string }).code = "EPERM";
        throw e;
      },
      () => acquireSyncLock(path),
    );

    expect(result.kind).toBe("contention");
    if (result.kind === "contention") {
      expect(result.liveness).toBe("permission-denied");
    }
  });

  test("releaseSyncLock unlinks the file", async () => {
    const path = join(dir, "db-sync.lock");
    const result = await acquireSyncLock(path);
    expect(result.kind).toBe("acquired");
    if (result.kind !== "acquired") return;
    await releaseSyncLock(result.handle);

    let exists = true;
    try {
      await stat(path);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  test("releaseSyncLock is idempotent if the file is already gone", async () => {
    const path = join(dir, "db-sync.lock");
    const result = await acquireSyncLock(path);
    expect(result.kind).toBe("acquired");
    if (result.kind !== "acquired") return;
    await rm(path, { force: true });

    // Must not throw.
    await releaseSyncLock(result.handle);
  });

  test("probePidLiveness returns 'alive' / 'stale' / 'permission-denied'", async () => {
    expect(
      await withPatchedKill(() => true, () => probePidLiveness(123)),
    ).toBe("alive");
    expect(
      await withPatchedKill(
        () => {
          const e = new Error("no");
          (e as Error & { code?: string }).code = "ESRCH";
          throw e;
        },
        () => probePidLiveness(123),
      ),
    ).toBe("stale");
    expect(
      await withPatchedKill(
        () => {
          const e = new Error("perm");
          (e as Error & { code?: string }).code = "EPERM";
          throw e;
        },
        () => probePidLiveness(123),
      ),
    ).toBe("permission-denied");
  });
});
