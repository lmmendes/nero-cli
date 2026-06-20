import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { migrate } from "../../src/db/schema.ts";
import { importDat } from "../../src/db/importer.ts";

async function ws(): Promise<{ dir: string; db: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "nero-importer-"));
  return {
    dir,
    db: join(dir, "hashes.db"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("DAT importer", () => {
  test("parses the well-formed mini DAT and inserts rows in one transaction", async () => {
    const w = await ws();
    try {
      const datPath = join(import.meta.dir, "..", "fixtures", "dats", "nointro-mini.dat");
      const db = new Database(w.db);
      migrate(db);
      const r = await importDat(db, { kind: "file", path: datPath });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.added).toBe(2);
        expect(r.value.total).toBe(2);
        expect(r.value.sourceId).toBe("nes");
      }
      const rows = db
        .query<{ machine: string; title: string; sha1: string; region: string | null }, []>(
          "SELECT machine, title, sha1, region FROM rom_hash ORDER BY title",
        )
        .all();
      expect(rows.length).toBe(2);
      expect(rows[0]?.machine).toBe("nes");
      expect(rows[0]?.title).toBe("Test Adventure (USA)");
      expect(rows[0]?.region).toBe("USA");
      expect(rows[1]?.region).toBe("Europe");

      const sources = db
        .query<{ id: string; entry_count: number }, []>(
          "SELECT id, entry_count FROM dat_source",
        )
        .all();
      expect(sources.length).toBe(1);
      expect(sources[0]?.id).toBe("nes");
      expect(sources[0]?.entry_count).toBe(2);
      db.close();
    } finally {
      await w.cleanup();
    }
  });

  test("rejects a malformed DAT with a typed error", async () => {
    const w = await ws();
    try {
      const datPath = join(import.meta.dir, "..", "fixtures", "dats", "malformed.dat");
      const db = new Database(w.db);
      migrate(db);
      const r = await importDat(db, { kind: "file", path: datPath });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe("parse-failed");
      }
      const count = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
        .get();
      expect(count?.c).toBe(0);
      db.close();
    } finally {
      await w.cleanup();
    }
  });

  test("rejects a DAT whose header.name is not a known machine", async () => {
    const w = await ws();
    try {
      const datPath = join(w.dir, "unknown-machine.dat");
      await writeFile(
        datPath,
        `<?xml version="1.0"?>
<datafile>
  <header><name>WhirlyGig 9000</name></header>
  <game name="X"><rom sha1="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/></game>
</datafile>`,
      );
      const db = new Database(w.db);
      migrate(db);
      const r = await importDat(db, { kind: "file", path: datPath });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe("unknown-machine");
      }
      db.close();
    } finally {
      await w.cleanup();
    }
  });

  test("explicit --machine option overrides header.name", async () => {
    const w = await ws();
    try {
      const datPath = join(w.dir, "override.dat");
      await writeFile(
        datPath,
        `<?xml version="1.0"?>
<datafile>
  <header><name>Whatever</name></header>
  <game name="Override Test">
    <rom sha1="cccccccccccccccccccccccccccccccccccccccc"
         md5="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
         crc="deadbeef"/>
  </game>
</datafile>`,
      );
      const db = new Database(w.db);
      migrate(db);
      const r = await importDat(db, { kind: "file", path: datPath }, { machine: "snes" });
      expect(r.ok).toBe(true);
      const row = db
        .query<{ machine: string }, [string]>(
          "SELECT machine FROM rom_hash WHERE sha1 = ?",
        )
        .get("cccccccccccccccccccccccccccccccccccccccc");
      expect(row?.machine).toBe("snes");
      db.close();
    } finally {
      await w.cleanup();
    }
  });
});
