import { describe, test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { migrate } from "../../src/db/schema.ts";
import { openReadOnly } from "../../src/db/repository.ts";
import {
  summarizeDb,
  formatBytes,
  formatTimestamp,
  formatThousands,
} from "../../src/db/stats.ts";

describe("formatBytes", () => {
  test("scales B → KB → MB → GB with one decimal", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.00 GB");
  });
});

describe("formatTimestamp", () => {
  test("renders an ISO timestamp as YYYY-MM-DD HH:MM UTC", () => {
    expect(formatTimestamp("2026-06-19T14:22:00Z")).toBe("2026-06-19 14:22 UTC");
    expect(formatTimestamp("2026-01-02T03:04:05.678Z")).toBe(
      "2026-01-02 03:04 UTC",
    );
  });

  test("null → 'never'", () => {
    expect(formatTimestamp(null)).toBe("never");
  });

  test("invalid input is returned untouched", () => {
    expect(formatTimestamp("not-a-date")).toBe("not-a-date");
  });
});

describe("formatThousands", () => {
  test("uses comma grouping (en-US)", () => {
    expect(formatThousands(0)).toBe("0");
    expect(formatThousands(999)).toBe("999");
    expect(formatThousands(1234)).toBe("1,234");
    expect(formatThousands(1234567)).toBe("1,234,567");
  });
});

describe("summarizeDb", () => {
  test("missing DB → status missing, all counts zero", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nero-stats-"));
    try {
      const dbPath = join(dir, "does-not-exist.db");
      const repo = openReadOnly(dbPath);
      const info = await summarizeDb(dbPath, repo);
      expect(info.status).toBe("missing");
      expect(info.fileSize).toBe(0);
      expect(info.totalEntries).toBe(0);
      expect(info.uniqueGames).toBe(0);
      expect(info.lastImportedAt).toBeNull();
      expect(info.sources).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("empty DB → status empty, file size > 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nero-stats-"));
    try {
      const dbPath = join(dir, "empty.db");
      const db = new Database(dbPath);
      migrate(db);
      db.close();

      const repo = openReadOnly(dbPath);
      const info = await summarizeDb(dbPath, repo);
      expect(info.status).toBe("empty");
      expect(info.fileSize).toBeGreaterThan(0);
      expect(info.totalEntries).toBe(0);
      expect(info.uniqueGames).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("populated DB with two sources reports correct counts and source breakdown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nero-stats-"));
    try {
      const dbPath = join(dir, "pop.db");
      const db = new Database(dbPath);
      migrate(db);
      const insert = db.query(
        `INSERT INTO rom_hash (sha1, md5, crc32, machine, title, region, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      // 3 nes rows: 2 distinct titles ("A", "B"), one of which has two regions.
      insert.run(
        "1".repeat(40),
        "1".repeat(32),
        "11111111",
        "nes",
        "A",
        "USA",
        "nes",
      );
      insert.run(
        "2".repeat(40),
        "2".repeat(32),
        "22222222",
        "nes",
        "A",
        "Europe",
        "nes",
      );
      insert.run(
        "3".repeat(40),
        "3".repeat(32),
        "33333333",
        "nes",
        "B",
        null,
        "nes",
      );
      // 1 snes row.
      insert.run(
        "4".repeat(40),
        "4".repeat(32),
        "44444444",
        "snes",
        "C",
        null,
        "snes",
      );

      db.query(
        `INSERT INTO dat_source (id, last_imported, entry_count, sha256)
         VALUES (?, ?, ?, ?)`,
      ).run("nes", "2026-06-19T14:22:00Z", 3, null);
      db.query(
        `INSERT INTO dat_source (id, last_imported, entry_count, sha256)
         VALUES (?, ?, ?, ?)`,
      ).run("snes", "2026-06-15T09:01:00Z", 1, null);
      db.close();

      const repo = openReadOnly(dbPath);
      try {
        const info = await summarizeDb(dbPath, repo);
        expect(info.status).toBe("populated");
        expect(info.totalEntries).toBe(4);
        expect(info.uniqueGames).toBe(3); // ("nes","A"), ("nes","B"), ("snes","C")
        expect(info.lastImportedAt).toBe("2026-06-19T14:22:00Z");
        expect(info.sources.length).toBe(2);
        const ids = info.sources.map((s) => s.id);
        expect(ids).toEqual(["nes", "snes"]);
        const nes = info.sources.find((s) => s.id === "nes")!;
        expect(nes.entryCount).toBe(3);
        expect(nes.lastImported).toBe("2026-06-19T14:22:00Z");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
