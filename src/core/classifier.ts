import { dirname } from "node:path";
import {
  AMBIGUOUS_DISC_EXTENSIONS,
  ARCADE_UMBRELLA_SUBMACHINES,
  byCanonical,
  byExtension,
  byFolderHint,
  type Machine,
} from "./machines.ts";
import { computeHashes, type Hashes, type PartialHashes } from "../util/hash.ts";
import {
  type Repo,
  type ReadOnlyRepo,
  type HashLookup,
  isReadable,
} from "../db/repository.ts";
import { readZipEntries, ZipReadError, type ZipEntry } from "../util/zip.ts";
import type { RomFile } from "./walker.ts";

/**
 * Where the classifier got its answer from.
 *
 * - `hash`: the inner SHA-1, MD-5, or CRC-32 matched a row in `rom_hash`
 *   (this includes zip-aware classification, where the inner CRC-32 was
 *   read from the archive's central directory and looked up in the DB).
 * - `filename`: the file's extension was claimed by exactly one machine
 *   in the taxonomy.
 * - `folder-hint`: the ancestor folder names matched a known machine
 *   alias (e.g. a `.zip` sitting in `snes/` — used as a fallback when
 *   neither hashing nor extension matching produced an answer, *and* as
 *   a tiebreaker when an ambiguous disc extension would otherwise pin
 *   the file to the wrong machine).
 * - `unidentified`: nothing matched.
 */
export type ClassificationSource =
  | "hash"
  | "filename"
  | "folder-hint"
  | "unidentified";

export interface Classification {
  readonly file: RomFile;
  readonly machine: Machine | null;
  readonly title: string;
  readonly source: ClassificationSource;
  readonly hashes: PartialHashes | null;
}

/**
 * Soft cap on the on-disk size of a `.zip` we're willing to fully hash
 * (SHA-1 + MD5 + CRC-32) when no inner-CRC lookup produced a hit. Arcade
 * zips are typically 1–100 MB; cartridge zips are even smaller. Disc
 * image zips (PS1, Saturn) are routinely >500 MB and their whole-zip
 * hashes don't appear in any DAT, so hashing them is wasted I/O.
 */
const ZIP_FALLBACK_HASH_MAX_BYTES = 200 * 1024 * 1024;

export async function classify(
  file: RomFile,
  repo: Repo,
): Promise<Classification> {
  const folderMachine = nearestFolderMachine(file.relativePath);
  const dbReadable = isReadable(repo) && repo.status === "populated";

  if (file.extension === "zip") {
    const z = await classifyZip(file, repo, dbReadable, folderMachine);
    if (z) return z;
  } else if (dbReadable) {
    const hashHit = await classifyByFullFileHash(file, repo, folderMachine);
    if (hashHit) return hashHit;
  }

  const byFilename = classifyByFilename(file, folderMachine);
  if (byFilename) return byFilename;

  if (folderMachine) {
    return {
      file,
      machine: folderMachine,
      title: deriveTitleFromFilename(file.fileName),
      source: "folder-hint",
      hashes: null,
    };
  }

  return {
    file,
    machine: null,
    title: deriveTitleFromFilename(file.fileName),
    source: "unidentified",
    hashes: null,
  };
}

async function classifyByFullFileHash(
  file: RomFile,
  repo: ReadOnlyRepo,
  folderMachine: Machine | null = null,
): Promise<Classification | null> {
  let hashes: Hashes;
  try {
    hashes = await computeHashes(file.absolutePath);
  } catch {
    return null;
  }

  const sha1Hit = repo.lookupBySha1(hashes.sha1);
  const md5Hit = sha1Hit ?? repo.lookupByMd5(hashes.md5);
  const hit = md5Hit ?? repo.lookupByCrc32(hashes.crc32);
  if (!hit) return null;

  return classificationFromHit(file, hit, hashes, "hash", folderMachine);
}

/**
 * Inspect a `.zip` archive's central directory and try to identify the
 * inner ROM(s) without decompressing.
 *
 * Strategy (in order):
 *   1. Read the central directory once.
 *   2. For each non-directory entry, look up its CRC-32 in `rom_hash`.
 *   3. If a single distinct (machine, title) wins outright, accept it.
 *      For arcade ROM sets (multi-file zips like Neo Geo / CPS) most
 *      entries land on the same machine even if individual titles vary —
 *      we use that machine majority and derive the title from the zip's
 *      filename so the catalog stays useful.
 *   4. If no CRC produced a hit but the zip has exactly one inner file
 *      whose extension is claimed by a machine, fall back to filename
 *      classification using that inner extension.
 *   5. If everything fails, return `null` so the outer pipeline can try
 *      folder-hint / unidentified handling.
 */
async function classifyZip(
  file: RomFile,
  repo: Repo,
  dbReadable: boolean,
  folderMachine: Machine | null,
): Promise<Classification | null> {
  let entries: ZipEntry[];
  try {
    entries = await readZipEntries(file.absolutePath);
  } catch (e) {
    if (e instanceof ZipReadError) return null;
    throw e;
  }

  const payload = entries.filter((e) => !e.isDirectory && e.uncompressedSize > 0);
  if (payload.length === 0) return null;

  // Single-file zip: classify against the one inner CRC32 / extension.
  if (payload.length === 1) {
    const inner = payload[0]!;
    if (dbReadable && isReadable(repo)) {
      const candidates = repo.lookupAllByCrc32(inner.crc32);
      const hit = pickByFolder(candidates, folderMachine) ?? candidates[0];
      if (hit) {
        return classificationFromHit(
          file,
          hit,
          { crc32: inner.crc32 },
          "hash",
          folderMachine,
        );
      }
    }

    const innerMachine = byExtension(inner.extension);
    if (innerMachine) {
      // Mirror the disc-extension disambiguation that classifyByFilename
      // applies to bare files: when the inner extension is one many
      // consoles claim AND the folder names a different known machine,
      // trust the folder hint.
      if (
        folderMachine &&
        folderMachine.canonical !== innerMachine.canonical &&
        AMBIGUOUS_DISC_EXTENSIONS.has(inner.extension)
      ) {
        return {
          file,
          machine: folderMachine,
          title: deriveTitleFromFilename(file.fileName),
          source: "folder-hint",
          hashes: { crc32: inner.crc32 },
        };
      }

      return {
        file,
        machine: innerMachine,
        title: deriveTitleFromFilename(file.fileName),
        source: "filename",
        hashes: { crc32: inner.crc32 },
      };
    }

    // Last-resort: fall through to whole-zip hashing below.
  } else {
    // Multi-file zip (arcade ROM sets, multi-track disc images, etc.).
    //
    // Prefer whole-zip hash BEFORE inner-CRC voting. Arcade dats (MAME,
    // FBNeo) hash the *whole* zip rather than the inner files; the
    // inner files are tiny (often <1 MB each) so individual CRC-32s
    // have a non-trivial chance of accidentally colliding with some
    // unrelated entry in the 100k+ row DB, which would otherwise cause
    // us to return a romname-derived title instead of the canonical one.
    if (
      dbReadable &&
      isReadable(repo) &&
      file.size > 0 &&
      file.size <= ZIP_FALLBACK_HASH_MAX_BYTES
    ) {
      const wholeFile = await classifyByFullFileHash(file, repo, folderMachine);
      if (wholeFile) return wholeFile;
    }

    // Fall back to inner-CRC32 majority voting. This is the right
    // approach for multi-track disc-image zips (PS1, Saturn) where
    // each track's CRC is in the dat individually but the whole-zip
    // hash isn't indexed anywhere.
    if (dbReadable && isReadable(repo)) {
      const machineVotes = new Map<string, number>();
      let firstHit: HashLookup | null = null;
      for (const entry of payload) {
        const candidates = repo.lookupAllByCrc32(entry.crc32);
        const hit = pickByFolder(candidates, folderMachine) ?? candidates[0];
        if (!hit) continue;
        machineVotes.set(hit.machine, (machineVotes.get(hit.machine) ?? 0) + 1);
        firstHit ??= hit;
      }

      if (firstHit && machineVotes.size > 0) {
        const winner = pickWinner(machineVotes);
        const machine = byCanonical(winner) ?? null;
        const refinedMachine = refineUmbrellaMachine(machine, folderMachine);
        return {
          file,
          machine: refinedMachine,
          title: deriveTitleFromFilename(file.fileName),
          source: "hash",
          hashes: null,
        };
      }
    }
  }

  // Single-file zip last-resort whole-zip hash fallback. (For multi-
  // file zips this already ran above, before inner-CRC voting.)
  if (
    payload.length === 1 &&
    dbReadable &&
    isReadable(repo) &&
    file.size > 0 &&
    file.size <= ZIP_FALLBACK_HASH_MAX_BYTES
  ) {
    const wholeFile = await classifyByFullFileHash(file, repo, folderMachine);
    if (wholeFile) return wholeFile;
  }

  return null;
}

function classifyByFilename(
  file: RomFile,
  folderMachine: Machine | null,
): Classification | null {
  if (!file.extension) return null;
  const machine = byExtension(file.extension);
  if (!machine) return null;

  // Disc images (`.bin`/`.cue`/`.iso`/`.chd`) are claimed by multiple
  // consoles. The first-come, first-served `byExtension` map pins them
  // to whichever machine declared them first — historically PS1. When
  // the parent folder names a different *known* machine, trust the
  // folder over the extension. This is what keeps Dreamcast tracks
  // out of the PlayStation section.
  if (
    folderMachine &&
    folderMachine.canonical !== machine.canonical &&
    AMBIGUOUS_DISC_EXTENSIONS.has(file.extension)
  ) {
    return {
      file,
      machine: folderMachine,
      title: deriveTitleFromFilename(file.fileName),
      source: "folder-hint",
      hashes: null,
    };
  }

  return {
    file,
    machine,
    title: deriveTitleFromFilename(file.fileName),
    source: "filename",
    hashes: null,
  };
}

function classificationFromHit(
  file: RomFile,
  hit: HashLookup,
  hashes: PartialHashes,
  source: "hash",
  folderMachine: Machine | null = null,
): Classification {
  const dbMachine = byCanonical(hit.machine) ?? null;
  const machine = refineUmbrellaMachine(dbMachine, folderMachine);
  return {
    file,
    machine,
    title: hit.title,
    source,
    hashes,
  };
}

/**
 * If a hash hit landed on the umbrella `arcade` machine but the file
 * sits inside a folder named for a more specific arcade board (CPS-1,
 * CPS-2, CPS-3, Neo Geo), promote the classification to the sub-board.
 * The DB-supplied title (e.g. "Cadillacs and Dinosaurs (World 930201)")
 * is preserved either way; only the machine bucket changes.
 *
 * For non-umbrella machines, returns the original DB machine unchanged.
 */
function refineUmbrellaMachine(
  dbMachine: Machine | null,
  folderMachine: Machine | null,
): Machine | null {
  if (!dbMachine) return dbMachine;
  if (dbMachine.canonical !== "arcade") return dbMachine;
  if (!folderMachine) return dbMachine;
  if (!ARCADE_UMBRELLA_SUBMACHINES.has(folderMachine.canonical)) return dbMachine;
  return folderMachine;
}

/**
 * Walk every ancestor folder of the given relative path and return the
 * first one that maps to a known machine via {@link byFolderHint}.
 *
 * Walking from the deepest ancestor up means a layout like
 * `Retro/Nintendo/snes/Game.zip` correctly resolves to SNES even though
 * `Retro` and `Nintendo` are themselves unmapped names.
 */
function nearestFolderMachine(relativePath: string): Machine | null {
  let current = dirname(relativePath);
  const seen = new Set<string>();
  while (current && current !== "." && current !== "/" && !seen.has(current)) {
    seen.add(current);
    const segment = current.includes("/")
      ? current.slice(current.lastIndexOf("/") + 1)
      : current;
    const machine = byFolderHint(segment);
    if (machine) return machine;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function pickByFolder(
  candidates: readonly HashLookup[],
  folderMachine: Machine | null,
): HashLookup | undefined {
  if (!folderMachine) return undefined;
  return candidates.find((c) => c.machine === folderMachine.canonical);
}

function pickWinner(votes: ReadonlyMap<string, number>): string {
  let bestMachine = "";
  let bestCount = -1;
  for (const [machine, count] of votes) {
    if (count > bestCount) {
      bestMachine = machine;
      bestCount = count;
    }
  }
  return bestMachine;
}

function deriveTitleFromFilename(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}
