import {
  mkdir,
  open,
  readFile,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Liveness probe outcome for a PID read from a stale lock file.
 *  - 'alive':              process exists (we treat the lock as held)
 *  - 'stale':              process does not exist (ESRCH) — safe to replace
 *  - 'permission-denied':  process exists but we lack rights to signal it
 *                          (EPERM) — treat as held; user must intervene
 */
export type Liveness = "alive" | "stale" | "permission-denied";

export type AcquireResult =
  | {
      readonly kind: "acquired";
      readonly handle: LockHandle;
    }
  | {
      readonly kind: "contention";
      readonly holderPid: number;
      readonly holderTimestamp: string;
      readonly liveness: Liveness;
    };

export interface LockHandle {
  readonly path: string;
  readonly pid: number;
  readonly acquiredAt: string;
}

/**
 * Probe whether a PID is alive on the host without delivering any signal.
 *
 * Uses POSIX `kill(pid, 0)`. On Windows, `process.kill(pid, 0)` returns
 * `true` for live processes and throws `ESRCH` for missing ones.
 */
export async function probePidLiveness(pid: number): Promise<Liveness> {
  if (!Number.isFinite(pid) || pid <= 0) return "stale";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "stale";
    if (code === "EPERM") return "permission-denied";
    // Unknown error — be conservative and treat as alive.
    return "alive";
  }
}

interface ParsedLock {
  readonly pid: number;
  readonly timestamp: string;
}

function parseLockContents(text: string): ParsedLock | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const tab = trimmed.indexOf("\t");
  const pidStr = tab >= 0 ? trimmed.slice(0, tab) : trimmed;
  const ts = tab >= 0 ? trimmed.slice(tab + 1).trim() : "";
  const pid = Number(pidStr);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  return { pid, timestamp: ts };
}

/**
 * Try to acquire a PID-style file lock at `path`.
 *
 * Atomically creates the file with `O_CREAT|O_EXCL`; on collision, reads
 * the holder's PID, probes liveness, and either reports contention
 * (returning the holder details) or — if the holder is a stale process
 * that died without releasing the lock — removes the file and retries
 * exactly once.
 */
export async function acquireSyncLock(path: string): Promise<AcquireResult> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const result = await tryWriteExclusive(path);
  if (result.kind === "acquired") return result;

  // Conflict — inspect the existing lock.
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    raw = "";
  }
  const parsed = parseLockContents(raw);
  if (!parsed) {
    // Unparseable lock — treat as stale, remove and retry once.
    try {
      await rm(path, { force: true });
    } catch {
      // ignore
    }
    return tryWriteExclusive(path);
  }

  const liveness = await probePidLiveness(parsed.pid);
  if (liveness === "alive" || liveness === "permission-denied") {
    return {
      kind: "contention",
      holderPid: parsed.pid,
      holderTimestamp: parsed.timestamp,
      liveness,
    };
  }

  // Stale: holder is gone. Clean up and retry once.
  try {
    await rm(path, { force: true });
  } catch {
    // ignore
  }
  const retried = await tryWriteExclusive(path);
  if (retried.kind === "acquired") return retried;
  // If we still can't take it after a stale-cleanup retry, surface the
  // current holder (likely a fresh acquirer that won the race).
  return {
    kind: "contention",
    holderPid: parsed.pid,
    holderTimestamp: parsed.timestamp,
    liveness,
  };
}

async function tryWriteExclusive(path: string): Promise<AcquireResult> {
  const acquiredAt = new Date().toISOString();
  const pid = process.pid;
  const payload = `${pid}\t${acquiredAt}\n`;

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      // Caller will inspect the existing file.
      return {
        kind: "contention",
        holderPid: -1,
        holderTimestamp: "",
        liveness: "alive",
      };
    }
    throw e;
  }

  try {
    await handle.writeFile(payload, "utf8");
    try {
      await handle.datasync();
    } catch {
      // datasync is best-effort; we still hold the lock on local fs
    }
  } finally {
    await handle.close();
  }

  return {
    kind: "acquired",
    handle: { path, pid, acquiredAt },
  };
}

/**
 * Release a previously-acquired lock. Idempotent: if the file is already
 * gone (e.g. the user ran `nero db sync` twice in quick succession and
 * the OS reaped the holder process), the call resolves without error.
 */
export async function releaseSyncLock(handle: LockHandle): Promise<void> {
  try {
    await unlink(handle.path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    throw e;
  }
}
