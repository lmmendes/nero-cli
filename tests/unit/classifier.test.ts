import { describe, test, expect } from "bun:test";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { classify } from "../../src/core/classifier.ts";
import { migrate } from "../../src/db/schema.ts";
import { openReadOnly } from "../../src/db/repository.ts";
import { computeHashesOfBytes } from "../../src/util/hash.ts";
import { byCanonical } from "../../src/core/machines.ts";
import type { RomFile } from "../../src/core/walker.ts";
import {
  buildSingleEntryZipStub,
  buildZipStub,
} from "../fixtures/zip/build-zip-stub.ts";

function insertHashRow(
  db: Database,
  args: {
    sha1?: string;
    md5?: string;
    crc32: string;
    machine: string;
    title: string;
  },
): void {
  // schema.ts requires sha1 NOT NULL — synthesize a deterministic stub
  // from the title when the test only cares about CRC32.
  const sha1 = args.sha1 ?? syntheticSha1(args.machine + ":" + args.title);
  db.query(
    "INSERT INTO rom_hash (sha1, md5, crc32, machine, title, region, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(sha1, args.md5 ?? null, args.crc32, args.machine, args.title, null, "test");
}

function syntheticSha1(seed: string): string {
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update("fixture:" + seed);
  return (hasher.digest("hex") as string).toLowerCase();
}

interface Workspace {
  readonly root: string;
  readonly dbPath: string;
  cleanup(): Promise<void>;
}

async function setupWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "nero-classifier-"));
  const dbPath = join(root, "hashes.db");
  return {
    root,
    dbPath,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function fileFor(absolutePath: string, fileName: string, ext: string): RomFile {
  return {
    absolutePath,
    relativePath: fileName,
    fileName,
    extension: ext,
    size: 0,
  };
}

describe("classifier", () => {
  test("hash hit takes precedence over filename hit (FR-014)", async () => {
    const ws = await setupWorkspace();
    try {
      const bytes = new TextEncoder().encode("HASH-PRECEDENCE-TEST");
      const file = join(ws.root, "Confused.gba"); // .gba would suggest GBA by filename
      await writeFile(file, bytes);
      const hashes = computeHashesOfBytes(bytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      db.query(
        "INSERT INTO rom_hash (sha1, md5, crc32, machine, title, region, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        hashes.sha1,
        hashes.md5,
        hashes.crc32,
        "snes",
        "Canonical SNES Title",
        null,
        "test",
      );
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          fileFor(file, "Confused.gba", "gba"),
          repo,
        );
        expect(c.source).toBe("hash");
        expect(c.machine?.canonical).toBe("snes");
        expect(c.title).toBe("Canonical SNES Title");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("DB empty falls back to filename heuristics (FR-015)", async () => {
    const ws = await setupWorkspace();
    try {
      const file = join(ws.root, "Empty.nes");
      await writeFile(file, "x");

      const db = new Database(ws.dbPath);
      migrate(db);
      db.close();

      const repo = openReadOnly(ws.dbPath);
      expect(repo.status).toBe("empty");
      try {
        const c = await classify(fileFor(file, "Empty.nes", "nes"), repo);
        expect(c.source).toBe("filename");
        expect(c.machine?.canonical).toBe("nes");
        expect(c.title).toBe("Empty");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("DB missing falls back to filename heuristics (FR-015)", async () => {
    const ws = await setupWorkspace();
    try {
      const file = join(ws.root, "Missing.gba");
      await writeFile(file, "x");

      const repo = openReadOnly(join(ws.root, "does-not-exist.db"));
      expect(repo.status).toBe("missing");

      const c = await classify(fileFor(file, "Missing.gba", "gba"), repo);
      expect(c.source).toBe("filename");
      expect(c.machine?.canonical).toBe("gba");
    } finally {
      await ws.cleanup();
    }
  });

  test("unrecognised extension yields Unidentified", async () => {
    const ws = await setupWorkspace();
    try {
      const file = join(ws.root, "Mystery.xyz");
      await writeFile(file, "x");

      const repo = openReadOnly(join(ws.root, "does-not-exist.db"));
      const c = await classify(fileFor(file, "Mystery.xyz", "xyz"), repo);
      expect(c.source).toBe("unidentified");
      expect(c.machine).toBeNull();
      expect(c.title).toBe("Mystery");
    } finally {
      await ws.cleanup();
    }
  });

  test("extension matching is case-insensitive (FR-013)", async () => {
    const ws = await setupWorkspace();
    try {
      const file = join(ws.root, "Caps.NES");
      await writeFile(file, "x");

      const repo = openReadOnly(join(ws.root, "does-not-exist.db"));
      const c = await classify(fileFor(file, "Caps.NES", "nes"), repo);
      expect(c.machine?.canonical).toBe("nes");
    } finally {
      await ws.cleanup();
    }
  });

  test("byCanonical sanity check (taxonomy wired)", () => {
    expect(byCanonical("snes")?.displayName).toBe("Super Nintendo");
    expect(byCanonical("SNES")?.canonical).toBe("snes");
    expect(byCanonical("does-not-exist")).toBeUndefined();
    void mkdir;
  });

  test("zip-aware: single-file zip is identified via the inner CRC-32", async () => {
    const ws = await setupWorkspace();
    try {
      const inner = new TextEncoder().encode("INNER-ROM-PAYLOAD");
      const innerCrc = (Bun.hash.crc32(inner) >>> 0)
        .toString(16)
        .padStart(8, "0");
      const zipBytes = buildSingleEntryZipStub(
        "Chrono Trigger (USA).sfc",
        inner,
      );
      const zipPath = join(ws.root, "Chrono Trigger (USA).zip");
      await writeFile(zipPath, zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      insertHashRow(db, {
        crc32: innerCrc,
        machine: "snes",
        title: "Chrono Trigger (USA)",
      });
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          fileFor(zipPath, "Chrono Trigger (USA).zip", "zip"),
          repo,
        );
        expect(c.source).toBe("hash");
        expect(c.machine?.canonical).toBe("snes");
        expect(c.title).toBe("Chrono Trigger (USA)");
        expect(c.hashes?.crc32).toBe(innerCrc);
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("zip-aware: multi-entry arcade zip wins by majority machine", async () => {
    const ws = await setupWorkspace();
    try {
      const a = new Uint8Array([1, 2, 3]);
      const b = new Uint8Array([4, 5, 6, 7]);
      const c = new Uint8Array([9, 9, 9, 9, 9]);
      const aCrc = (Bun.hash.crc32(a) >>> 0).toString(16).padStart(8, "0");
      const bCrc = (Bun.hash.crc32(b) >>> 0).toString(16).padStart(8, "0");
      const cCrc = (Bun.hash.crc32(c) >>> 0).toString(16).padStart(8, "0");
      const zipBytes = buildZipStub([
        { name: "garou-c1.c1", body: a },
        { name: "garou-c2.c2", body: b },
        { name: "garou-m1.m1", body: c },
      ]);
      const zipPath = join(ws.root, "garou.zip");
      await writeFile(zipPath, zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      // Two entries match neogeo, one matches snes — neogeo should win.
      insertHashRow(db, { crc32: aCrc, machine: "neogeo", title: "Garou: Mark of the Wolves (P1)" });
      insertHashRow(db, { crc32: bCrc, machine: "neogeo", title: "Garou: Mark of the Wolves (P2)" });
      insertHashRow(db, { crc32: cCrc, machine: "snes", title: "Unrelated SNES game" });
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const cls = await classify(
          fileFor(zipPath, "garou.zip", "zip"),
          repo,
        );
        expect(cls.source).toBe("hash");
        expect(cls.machine?.canonical).toBe("neogeo");
        expect(cls.title).toBe("garou");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("zip-aware: missing CRC falls back to inner-extension filename matching", async () => {
    const ws = await setupWorkspace();
    try {
      const zipBytes = buildSingleEntryZipStub(
        "Mystery Cart.gba",
        new TextEncoder().encode("UNKNOWN"),
      );
      const zipPath = join(ws.root, "Mystery.zip");
      await writeFile(zipPath, zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          fileFor(zipPath, "Mystery.zip", "zip"),
          repo,
        );
        // CRC32 lookup misses on an empty DB; inner extension `.gba` rescues it.
        expect(c.source).toBe("filename");
        expect(c.machine?.canonical).toBe("gba");
        expect(c.hashes?.crc32).toBeDefined();
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("folder-hint fallback: orphan file in named folder gets the right machine", async () => {
    const ws = await setupWorkspace();
    try {
      const dir = join(ws.root, "snes");
      await mkdir(dir, { recursive: true });
      const file = join(dir, "Mystery.unknown");
      await writeFile(file, "x");

      const repo = openReadOnly(join(ws.root, "no-such.db"));
      const c = await classify(
        {
          absolutePath: file,
          relativePath: "snes/Mystery.unknown",
          fileName: "Mystery.unknown",
          extension: "unknown",
          size: 1,
        },
        repo,
      );
      expect(c.source).toBe("folder-hint");
      expect(c.machine?.canonical).toBe("snes");
      expect(c.title).toBe("Mystery");
    } finally {
      await ws.cleanup();
    }
  });

  test("ambiguous disc extensions: folder hint disambiguates Dreamcast tracks from PS1", async () => {
    const ws = await setupWorkspace();
    try {
      const dir = join(ws.root, "dreamcast", "Crazy Taxi (Europe)");
      await mkdir(dir, { recursive: true });
      const file = join(dir, "Crazy Taxi (Europe) (Track 01).bin");
      await writeFile(file, "x");

      const repo = openReadOnly(join(ws.root, "no-such.db"));
      const c = await classify(
        {
          absolutePath: file,
          relativePath: "dreamcast/Crazy Taxi (Europe)/Crazy Taxi (Europe) (Track 01).bin",
          fileName: "Crazy Taxi (Europe) (Track 01).bin",
          extension: "bin",
          size: 1,
        },
        repo,
      );
      // Without disambiguation, .bin would be claimed by PS1 (registered first).
      // The dreamcast/ ancestor folder hint flips this to dreamcast.
      expect(c.machine?.canonical).toBe("dreamcast");
      expect(c.source).toBe("folder-hint");
    } finally {
      await ws.cleanup();
    }
  });

  test("zip-aware: inner ambiguous disc extension also honors folder hint disambiguation", async () => {
    const ws = await setupWorkspace();
    try {
      const dir = join(ws.root, "dreamcast");
      await mkdir(dir, { recursive: true });
      const zipBytes = buildSingleEntryZipStub(
        "Track 01.cue",
        "ambiguous body",
      );
      const zipPath = join(dir, "Crazy Taxi.zip");
      await writeFile(zipPath, zipBytes);

      const repo = openReadOnly(join(ws.root, "no-such.db"));
      const c = await classify(
        {
          absolutePath: zipPath,
          relativePath: "dreamcast/Crazy Taxi.zip",
          fileName: "Crazy Taxi.zip",
          extension: "zip",
          size: zipBytes.length,
        },
        repo,
      );
      // .cue would normally pin to PS1 (registered first); the dreamcast/
      // folder hint flips it to dreamcast even though we found the
      // extension by peeking inside the zip.
      expect(c.machine?.canonical).toBe("dreamcast");
      expect(c.source).toBe("folder-hint");
    } finally {
      await ws.cleanup();
    }
  });

  test("whole-zip hash fallback identifies arcade zips when inner CRCs miss (v1.3)", async () => {
    const ws = await setupWorkspace();
    try {
      // Arcade DATs (MAME, FBNeo) hash the *whole* zip rather than the
      // inner files, so neither inner-CRC nor inner-extension matching
      // catches them. The classifier's whole-zip hash fallback fills
      // this gap.
      const dir = join(ws.root, "cps1");
      await mkdir(dir, { recursive: true });
      const zipBytes = buildZipStub([
        { name: "rom1.c1", body: new Uint8Array([1, 2, 3]) },
        { name: "rom2.c2", body: new Uint8Array([4, 5, 6]) },
        { name: "rom3.m1", body: new Uint8Array([7, 8, 9]) },
      ]);
      const zipPath = join(dir, "dino.zip");
      await writeFile(zipPath, zipBytes);
      const wholeZipHashes = computeHashesOfBytes(zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      // Insert a row keyed by the whole-zip hashes, attributed to the
      // umbrella `arcade` machine — that's how MAME.rdb imports arrive.
      insertHashRow(db, {
        sha1: wholeZipHashes.sha1,
        md5: wholeZipHashes.md5,
        crc32: wholeZipHashes.crc32,
        machine: "arcade",
        title: "Cadillacs and Dinosaurs (World 930201)",
      });
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          {
            absolutePath: zipPath,
            relativePath: "cps1/dino.zip",
            fileName: "dino.zip",
            extension: "zip",
            size: zipBytes.length,
          },
          repo,
        );
        expect(c.source).toBe("hash");
        // Arcade umbrella substitution: machine becomes cps1 (from
        // folder), title comes from the DB.
        expect(c.machine?.canonical).toBe("cps1");
        expect(c.title).toBe("Cadillacs and Dinosaurs (World 930201)");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("arcade umbrella substitution: arcade hit + neogeo folder → neogeo machine", async () => {
    const ws = await setupWorkspace();
    try {
      const dir = join(ws.root, "neogeo");
      await mkdir(dir, { recursive: true });
      const zipBytes = buildZipStub([
        { name: "garou-c1.c1", body: new Uint8Array([1, 2]) },
        { name: "garou-m1.m1", body: new Uint8Array([3, 4]) },
      ]);
      const zipPath = join(dir, "garou.zip");
      await writeFile(zipPath, zipBytes);
      const hashes = computeHashesOfBytes(zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      insertHashRow(db, {
        sha1: hashes.sha1,
        md5: hashes.md5,
        crc32: hashes.crc32,
        machine: "arcade",
        title: "Garou - Mark of the Wolves (NGM-2530)",
      });
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          {
            absolutePath: zipPath,
            relativePath: "neogeo/garou.zip",
            fileName: "garou.zip",
            extension: "zip",
            size: zipBytes.length,
          },
          repo,
        );
        expect(c.source).toBe("hash");
        expect(c.machine?.canonical).toBe("neogeo");
        expect(c.title).toBe("Garou - Mark of the Wolves (NGM-2530)");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("arcade umbrella substitution: arcade hit with no arcade folder stays as arcade", async () => {
    const ws = await setupWorkspace();
    try {
      // Multi-entry zip with no claimed inner extensions and no folder
      // hint forces the classifier all the way to the whole-zip fallback.
      const zipBytes = buildZipStub([
        { name: "rom1.c1", body: new Uint8Array([1, 2, 3]) },
        { name: "rom2.c2", body: new Uint8Array([4, 5, 6]) },
      ]);
      const zipPath = join(ws.root, "Loose.zip");
      await writeFile(zipPath, zipBytes);
      const hashes = computeHashesOfBytes(zipBytes);

      const db = new Database(ws.dbPath);
      migrate(db);
      insertHashRow(db, {
        sha1: hashes.sha1,
        md5: hashes.md5,
        crc32: hashes.crc32,
        machine: "arcade",
        title: "Generic Arcade Title",
      });
      db.close();

      const repo = openReadOnly(ws.dbPath);
      try {
        const c = await classify(
          {
            absolutePath: zipPath,
            relativePath: "Loose.zip",
            fileName: "Loose.zip",
            extension: "zip",
            size: zipBytes.length,
          },
          repo,
        );
        expect(c.source).toBe("hash");
        // No arcade-board folder → keep umbrella.
        expect(c.machine?.canonical).toBe("arcade");
      } finally {
        if (repo.db) repo.close();
      }
    } finally {
      await ws.cleanup();
    }
  });

  test("md/ folder alias maps to Mega Drive / Genesis (regression for v1.2)", async () => {
    const ws = await setupWorkspace();
    try {
      const dir = join(ws.root, "md");
      await mkdir(dir, { recursive: true });
      const file = join(dir, "Aladdin (Europe).zip");
      // Even an empty zip body should still resolve via folder hint.
      await writeFile(file, buildSingleEntryZipStub("inner.unknown", "x"));

      const repo = openReadOnly(join(ws.root, "no-such.db"));
      const c = await classify(
        {
          absolutePath: file,
          relativePath: "md/Aladdin (Europe).zip",
          fileName: "Aladdin (Europe).zip",
          extension: "zip",
          size: 1,
        },
        repo,
      );
      expect(c.machine?.canonical).toBe("genesis");
    } finally {
      await ws.cleanup();
    }
  });
});
