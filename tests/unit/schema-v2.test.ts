import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate, SCHEMA_VERSION } from "../../src/db/schema.ts";

interface ColRow {
  readonly name: string;
}

function tableColumns(db: Database, table: string): ReadonlySet<string> {
  const rows = db
    .query<ColRow, []>(`PRAGMA table_info(${table})`)
    .all();
  return new Set(rows.map((r) => r.name));
}

function maxSchemaVersion(db: Database): number | null {
  const row = db
    .query<{ v: number | null }, []>(
      "SELECT MAX(version) AS v FROM schema_meta",
    )
    .get();
  return row?.v ?? null;
}

const V2_NEW_COLUMNS = [
  "origin_url",
  "final_url",
  "etag",
  "last_modified",
  "fetched_at",
  "bytes_received",
] as const;

describe("schema migration v1 → v2", () => {
  test("SCHEMA_VERSION is 2", () => {
    expect(SCHEMA_VERSION).toBe(2);
  });

  test("fresh DB ends at v2 with all v1 + v2 columns present", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);

      expect(maxSchemaVersion(db)).toBe(2);

      const cols = tableColumns(db, "dat_source");
      // v1 columns
      expect(cols.has("id")).toBe(true);
      expect(cols.has("last_imported")).toBe(true);
      expect(cols.has("entry_count")).toBe(true);
      expect(cols.has("sha256")).toBe(true);
      // v2 columns
      for (const c of V2_NEW_COLUMNS) {
        expect(cols.has(c)).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  test("v1 DB with rows: migration adds v2 columns and bumps version, leaving rows intact", () => {
    const db = new Database(":memory:");
    try {
      // Manually seed a v1 schema (the column set feature 001 originally shipped).
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(`CREATE TABLE schema_meta (
        version INTEGER PRIMARY KEY,
        applied TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE rom_hash (
        sha1    TEXT NOT NULL,
        md5     TEXT,
        crc32   TEXT,
        machine TEXT NOT NULL,
        title   TEXT NOT NULL,
        region  TEXT,
        source  TEXT NOT NULL,
        PRIMARY KEY (sha1)
      )`);
      db.exec(`CREATE INDEX rom_hash_md5_idx ON rom_hash (md5)`);
      db.exec(`CREATE INDEX rom_hash_crc32_idx ON rom_hash (crc32)`);
      db.exec(`CREATE TABLE dat_source (
        id            TEXT NOT NULL PRIMARY KEY,
        last_imported TEXT NOT NULL,
        entry_count   INTEGER NOT NULL,
        sha256        TEXT
      )`);
      db.query("INSERT INTO schema_meta (version, applied) VALUES (?, ?)").run(
        1,
        "2026-01-01T00:00:00Z",
      );
      db.query(
        `INSERT INTO dat_source (id, last_imported, entry_count, sha256)
         VALUES (?, ?, ?, ?)`,
      ).run("legacy-source", "2026-01-02T00:00:00Z", 42, "deadbeef");
      db.query(
        `INSERT INTO rom_hash (sha1, md5, crc32, machine, title, region, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "a".repeat(40),
        "b".repeat(32),
        "12345678",
        "snes",
        "Test ROM",
        null,
        "legacy-source",
      );

      // Sanity-check pre-migration state.
      expect(maxSchemaVersion(db)).toBe(1);
      const beforeCols = tableColumns(db, "dat_source");
      for (const c of V2_NEW_COLUMNS) {
        expect(beforeCols.has(c)).toBe(false);
      }

      migrate(db);

      // Post-migration assertions.
      expect(maxSchemaVersion(db)).toBe(2);
      const afterCols = tableColumns(db, "dat_source");
      for (const c of V2_NEW_COLUMNS) {
        expect(afterCols.has(c)).toBe(true);
      }
      // Existing row preserved; v2 columns are NULL.
      const row = db
        .query<{
          id: string;
          entry_count: number;
          origin_url: string | null;
          etag: string | null;
        }, []>(
          `SELECT id, entry_count, origin_url, etag
             FROM dat_source WHERE id = 'legacy-source'`,
        )
        .get();
      expect(row?.id).toBe("legacy-source");
      expect(row?.entry_count).toBe(42);
      expect(row?.origin_url).toBeNull();
      expect(row?.etag).toBeNull();
      // Hash row preserved.
      const hashCount = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
        .get();
      expect(hashCount?.c).toBe(1);
    } finally {
      db.close();
    }
  });

  test("re-running migrate on a v2 DB is a no-op (no error, no extra version row)", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      const versionsBefore = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM schema_meta")
        .get()?.c ?? 0;

      migrate(db);

      const versionsAfter = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM schema_meta")
        .get()?.c ?? 0;
      expect(versionsAfter).toBe(versionsBefore);
      expect(maxSchemaVersion(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  test("v2 columns are nullable (additive migration)", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      // Legal because columns are nullable.
      db.query(
        `INSERT INTO dat_source (id, last_imported, entry_count, sha256)
         VALUES (?, ?, ?, ?)`,
      ).run("nullable-test", "2026-01-01T00:00:00Z", 0, null);
      const row = db
        .query<{
          origin_url: string | null;
          fetched_at: string | null;
          bytes_received: number | null;
        }, []>(
          `SELECT origin_url, fetched_at, bytes_received
             FROM dat_source WHERE id = 'nullable-test'`,
        )
        .get();
      expect(row?.origin_url).toBeNull();
      expect(row?.fetched_at).toBeNull();
      expect(row?.bytes_received).toBeNull();
    } finally {
      db.close();
    }
  });
});
