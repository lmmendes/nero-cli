import type { Database } from "bun:sqlite";

export const SCHEMA_VERSION = 2;

const V1_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS schema_meta (
     version INTEGER PRIMARY KEY,
     applied TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS rom_hash (
     sha1    TEXT NOT NULL,
     md5     TEXT,
     crc32   TEXT,
     machine TEXT NOT NULL,
     title   TEXT NOT NULL,
     region  TEXT,
     source  TEXT NOT NULL,
     PRIMARY KEY (sha1)
   )`,
  `CREATE INDEX IF NOT EXISTS rom_hash_md5_idx ON rom_hash (md5)`,
  `CREATE INDEX IF NOT EXISTS rom_hash_crc32_idx ON rom_hash (crc32)`,
  `CREATE TABLE IF NOT EXISTS dat_source (
     id            TEXT NOT NULL PRIMARY KEY,
     last_imported TEXT NOT NULL,
     entry_count   INTEGER NOT NULL,
     sha256        TEXT
   )`,
];

const V2_COLUMNS: ReadonlyArray<readonly [name: string, sql: string]> = [
  ["origin_url", "ALTER TABLE dat_source ADD COLUMN origin_url TEXT"],
  ["final_url", "ALTER TABLE dat_source ADD COLUMN final_url TEXT"],
  ["etag", "ALTER TABLE dat_source ADD COLUMN etag TEXT"],
  ["last_modified", "ALTER TABLE dat_source ADD COLUMN last_modified TEXT"],
  ["fetched_at", "ALTER TABLE dat_source ADD COLUMN fetched_at TEXT"],
  ["bytes_received", "ALTER TABLE dat_source ADD COLUMN bytes_received INTEGER"],
  // Phase 7 (RDB pivot): record which DAT format was imported per source
  // so `nero db status` can surface it. Additive; old rows show NULL.
  ["format", "ALTER TABLE dat_source ADD COLUMN format TEXT"],
];

export function migrate(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");

  for (const sql of V1_STATEMENTS) db.exec(sql);

  applyV2Migration(db);

  const row = db
    .query<{ version: number | null }, []>(
      "SELECT MAX(version) AS version FROM schema_meta",
    )
    .get();
  const current = row?.version ?? 0;
  if (current < SCHEMA_VERSION) {
    const insert = db.query(
      "INSERT INTO schema_meta (version, applied) VALUES (?, ?)",
    );
    for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
      insert.run(v, new Date().toISOString());
    }
  }
}

function applyV2Migration(db: Database): void {
  const existing = new Set<string>();
  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(dat_source)")
    .all();
  for (const c of cols) existing.add(c.name);

  for (const [name, sql] of V2_COLUMNS) {
    if (!existing.has(name)) {
      db.exec(sql);
    }
  }
}
