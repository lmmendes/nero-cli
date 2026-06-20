import { join } from "node:path";

export interface DbLocationEnv {
  readonly platform: NodeJS.Platform;
  readonly env: Record<string, string | undefined>;
  readonly homedir: string;
}

export function defaultEnv(): DbLocationEnv {
  return {
    platform: process.platform,
    env: process.env as Record<string, string | undefined>,
    homedir: process.env["HOME"] ?? process.env["USERPROFILE"] ?? "",
  };
}

export function resolveDbDir(env: DbLocationEnv = defaultEnv()): string {
  const { platform } = env;

  if (platform === "darwin") {
    return join(env.homedir, "Library", "Application Support", "nero");
  }

  if (platform === "win32") {
    const appData = env.env["APPDATA"];
    if (appData) return join(appData, "nero");
    return join(env.homedir, "AppData", "Roaming", "nero");
  }

  const xdg = env.env["XDG_DATA_HOME"];
  if (xdg && xdg.length > 0) return join(xdg, "nero");
  return join(env.homedir, ".local", "share", "nero");
}

export function resolveDbPath(env: DbLocationEnv = defaultEnv()): string {
  return join(resolveDbDir(env), "hashes.db");
}

export function resolveSyncLockPath(
  env: DbLocationEnv = defaultEnv(),
): string {
  return join(resolveDbDir(env), "db-sync.lock");
}

export function resolveCacheDir(env: DbLocationEnv = defaultEnv()): string {
  return join(resolveDbDir(env), "dats");
}
