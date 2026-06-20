import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

export type DbStatus = "populated" | "empty" | "missing" | "corrupt";

export interface HashLookup {
  readonly machine: string;
  readonly title: string;
}

export interface ReadOnlyRepo {
  readonly db: Database;
  readonly status: DbStatus;
  lookupBySha1(sha1: string): HashLookup | null;
  lookupByMd5(md5: string): HashLookup | null;
  lookupByCrc32(crc32: string): HashLookup | null;
  /**
   * Return every `rom_hash` row that shares the given CRC-32. Useful when
   * the only available hash is a 32-bit CRC (e.g. parsed from a zip's
   * central directory) and the caller needs to disambiguate between
   * candidates that legitimately share a checksum across machines.
   */
  lookupAllByCrc32(crc32: string): HashLookup[];
  close(): void;
}

export interface MissingRepo {
  readonly db: null;
  readonly status: "missing" | "corrupt";
}

export type Repo = ReadOnlyRepo | MissingRepo;

export function openReadOnly(path: string): Repo {
  if (!existsSync(path)) {
    return { db: null, status: "missing" };
  }

  let db: Database;
  try {
    db = new Database(path, { readonly: true });
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch {
    return { db: null, status: "corrupt" };
  }

  let status: DbStatus = "populated";
  try {
    const row = db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
      .get();
    if (!row || row.c === 0) status = "empty";
  } catch {
    db.close();
    return { db: null, status: "corrupt" };
  }

  const stmtSha1 = db.query<HashLookup, [string]>(
    "SELECT machine, title FROM rom_hash WHERE sha1 = ? LIMIT 1",
  );
  const stmtMd5 = db.query<HashLookup, [string]>(
    "SELECT machine, title FROM rom_hash WHERE md5 = ? LIMIT 1",
  );
  const stmtCrc32 = db.query<HashLookup, [string]>(
    "SELECT machine, title FROM rom_hash WHERE crc32 = ? LIMIT 1",
  );
  const stmtAllCrc32 = db.query<HashLookup, [string]>(
    "SELECT machine, title FROM rom_hash WHERE crc32 = ?",
  );

  return {
    db,
    status,
    lookupBySha1(sha1) {
      return stmtSha1.get(sha1) ?? null;
    },
    lookupByMd5(md5) {
      return stmtMd5.get(md5) ?? null;
    },
    lookupByCrc32(crc32) {
      return stmtCrc32.get(crc32) ?? null;
    },
    lookupAllByCrc32(crc32) {
      return stmtAllCrc32.all(crc32);
    },
    close() {
      db.close();
    },
  };
}

export function isReadable(repo: Repo): repo is ReadOnlyRepo {
  return repo.db !== null;
}
