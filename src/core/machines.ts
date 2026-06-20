export interface Machine {
  readonly canonical: string;
  readonly displayName: string;
  readonly extensions: readonly string[];
  readonly folderHints: readonly string[];
}

function hint(...names: string[]): readonly string[] {
  return names.map(normalizeFolderName);
}

export const MACHINES: readonly Machine[] = [
  {
    canonical: "nes",
    displayName: "Nintendo Entertainment System",
    extensions: ["nes"],
    folderHints: hint(
      "nes",
      "nintendo entertainment system",
      "famicom",
    ),
  },
  {
    canonical: "snes",
    displayName: "Super Nintendo",
    extensions: ["smc", "sfc"],
    folderHints: hint(
      "snes",
      "super nintendo",
      "super nintendo entertainment system",
      "super famicom",
      "sfc",
    ),
  },
  {
    canonical: "gb",
    displayName: "Game Boy",
    extensions: ["gb"],
    folderHints: hint("gb", "game boy", "gameboy"),
  },
  {
    canonical: "gbc",
    displayName: "Game Boy Color",
    extensions: ["gbc"],
    folderHints: hint("gbc", "game boy color", "gameboy color"),
  },
  {
    canonical: "gba",
    displayName: "Game Boy Advance",
    extensions: ["gba"],
    folderHints: hint("gba", "game boy advance", "gameboy advance"),
  },
  {
    canonical: "n64",
    displayName: "Nintendo 64",
    extensions: ["n64", "z64", "v64"],
    folderHints: hint("n64", "nintendo 64"),
  },
  {
    canonical: "genesis",
    displayName: "Mega Drive / Genesis",
    extensions: ["md", "gen", "smd"],
    folderHints: hint(
      "genesis",
      "md",
      "mega drive",
      "megadrive",
      "sega genesis",
      "sega mega drive",
      "sega megadrive",
    ),
  },
  {
    canonical: "sms",
    displayName: "Master System",
    extensions: ["sms"],
    folderHints: hint(
      "sms",
      "master system",
      "sega master system",
    ),
  },
  {
    canonical: "gg",
    displayName: "Game Gear",
    extensions: ["gg"],
    folderHints: hint("gg", "game gear", "gamegear", "sega game gear"),
  },
  {
    canonical: "ps1",
    displayName: "PlayStation",
    extensions: ["bin", "cue", "iso", "chd"],
    folderHints: hint(
      "ps1",
      "psx",
      "playstation",
      "sony playstation",
    ),
  },
  // v1.1 expansion (2026-06-20): seven additional machines requested
  // for `nero db sync`. Six map to libretro RDB sources at
  // /master/rdb/; Wii U has no upstream RDB on the libretro mirror
  // and lives on the manifest skip-list (see src/db/manifest.ts).
  //
  // Disc-based consoles (gamecube, wii, wiiu, saturn, ps2, ps3)
  // share generic image extensions (.iso, .bin, .cue, .chd) with
  // PS1, which was added first; the by-extension matcher uses
  // first-come-first-serve, so the `extensions` field below lists
  // only the format-distinct extensions each machine owns. Disc
  // images that share extensions still get classified correctly
  // when they sit inside a console-named folder (folder-hint match)
  // or when their hash is in the local DB after `db sync`.
  {
    canonical: "gamecube",
    displayName: "Nintendo GameCube",
    // .gcm = native GameCube image; .gcz = compressed (Dolphin).
    extensions: ["gcm", "gcz"],
    folderHints: hint(
      "gamecube",
      "game cube",
      "nintendo gamecube",
      "ngc",
    ),
  },
  {
    canonical: "wii",
    displayName: "Nintendo Wii",
    // .wbfs is the Wii Backup File System used by USB loaders.
    extensions: ["wbfs"],
    folderHints: hint("wii", "nintendo wii"),
  },
  {
    canonical: "wiiu",
    displayName: "Nintendo Wii U",
    // .wux = compressed Wii U disc image.
    extensions: ["wux"],
    folderHints: hint("wiiu", "wii u", "nintendo wii u"),
  },
  {
    canonical: "saturn",
    displayName: "Sega Saturn",
    // No format-distinct single-file extension; folder hints + hash
    // identification (after `db sync`) drive classification.
    extensions: [],
    folderHints: hint("saturn", "sega saturn"),
  },
  {
    canonical: "neogeo",
    displayName: "SNK Neo Geo",
    // Cartridge / arcade ROMs ship as multi-file .zip bundles in
    // MAME / FBNeo; there's no canonical single-file ROM extension.
    extensions: [],
    folderHints: hint(
      "neogeo",
      "neo geo",
      "snk neo geo",
      "snk neogeo",
    ),
  },
  {
    canonical: "ps2",
    displayName: "PlayStation 2",
    extensions: [],
    folderHints: hint(
      "ps2",
      "playstation 2",
      "sony playstation 2",
    ),
  },
  {
    canonical: "ps3",
    displayName: "PlayStation 3",
    // .pkg = PSN package; somewhat PS3-distinct on disc.
    extensions: ["pkg"],
    folderHints: hint(
      "ps3",
      "playstation 3",
      "sony playstation 3",
    ),
  },
  {
    canonical: "dreamcast",
    displayName: "Sega Dreamcast",
    // .gdi = GD-ROM image, distinctive to Dreamcast. Track .bin/.cue files
    // share extensions with PS1 so we rely on folder hints to disambiguate
    // (see AMBIGUOUS_DISC_EXTENSIONS below).
    extensions: ["gdi"],
    folderHints: hint(
      "dreamcast",
      "dc",
      "sega dreamcast",
    ),
  },
  // v1.3 (2026-06-20): arcade boards. Capcom Play System I/II/III ship as
  // multi-file MAME / FBNeo zip sets — there are no canonical single-file
  // ROM extensions. Identification works in two layers:
  //   1. Folder hint  (`cps1/`, `cps2/`, etc.) for machine assignment.
  //   2. Hash ID through the umbrella `arcade` machine, which is the bucket
  //      `db sync` imports MAME.rdb / FBNeo Arcade Games.rdb entries into.
  //      Arcade DATs hash the *whole* zip (unlike No-Intro cartridge DATs
  //      that hash the inner ROM), so the classifier's whole-zip hash
  //      fallback in `src/core/classifier.ts` is what unlocks them.
  // When an arcade hash hit lands on the umbrella machine but the file
  // sits inside a `cps1/`/`cps2/`/`cps3/`/`neogeo/` folder, the classifier
  // substitutes the folder-hint machine while keeping the DB title — see
  // ARCADE_UMBRELLA_SUBMACHINES below.
  {
    canonical: "cps1",
    displayName: "Capcom Play System 1",
    extensions: [],
    folderHints: hint(
      "cps1",
      "cps-1",
      "cps i",
      "capcom play system",
      "capcom play system 1",
      "capcom play system i",
    ),
  },
  {
    canonical: "cps2",
    displayName: "Capcom Play System 2",
    extensions: [],
    folderHints: hint(
      "cps2",
      "cps-2",
      "cps ii",
      "capcom play system 2",
      "capcom play system ii",
    ),
  },
  {
    canonical: "cps3",
    displayName: "Capcom Play System 3",
    extensions: [],
    folderHints: hint(
      "cps3",
      "cps-3",
      "cps iii",
      "capcom play system 3",
      "capcom play system iii",
    ),
  },
  {
    canonical: "arcade",
    displayName: "Arcade",
    extensions: [],
    // Folder-hint values double as resolution targets for `db update --from
    // /path/to/MAME.rdb` (where the importer falls back to filename-derived
    // hints). Keeping `mame`/`fbneo`/`finalburn neo` here lets users import
    // either source by URL or local file without an explicit `--machine`.
    folderHints: hint(
      "arcade",
      "mame",
      "fbneo",
      "finalburn neo",
    ),
  },
];

/**
 * Sub-machines that are part of the arcade family but are *more specific*
 * than the umbrella `arcade` machine. When `db sync` imports MAME.rdb,
 * every entry is attributed to `arcade` (the dat is a flat aggregate with
 * no per-board metadata). The classifier then uses this set to refine the
 * machine post-lookup: a hash hit landing on `arcade` for a file in
 * `cps1/Game.zip` becomes a CPS-1 classification, with the canonical
 * title carried over from the DB.
 */
export const ARCADE_UMBRELLA_SUBMACHINES: ReadonlySet<string> = new Set([
  "cps1",
  "cps2",
  "cps3",
  "neogeo",
]);

/**
 * Optical-disc extensions that more than one machine legitimately claims
 * (`.bin`/`.cue` track pairs, raw `.iso` images, MAME `.chd` containers).
 * The classifier still uses these for first-pass machine assignment, but
 * when a parent folder *names* a different machine the folder hint wins —
 * that's how a Dreamcast track that happens to live in `dreamcast/` stays
 * classified as Dreamcast instead of getting swallowed by PS1's claim.
 */
export const AMBIGUOUS_DISC_EXTENSIONS: ReadonlySet<string> = new Set([
  "bin",
  "cue",
  "iso",
  "chd",
]);

const BY_CANONICAL = new Map(MACHINES.map((m) => [m.canonical, m]));

const BY_EXT = new Map<string, Machine>();
for (const m of MACHINES) {
  for (const ext of m.extensions) {
    if (!BY_EXT.has(ext)) BY_EXT.set(ext, m);
  }
}

const BY_HINT = new Map<string, Machine>();
for (const m of MACHINES) {
  for (const hintName of m.folderHints) {
    if (!BY_HINT.has(hintName)) BY_HINT.set(hintName, m);
  }
}

export function byCanonical(name: string): Machine | undefined {
  return BY_CANONICAL.get(name.toLowerCase());
}

export function byExtension(ext: string): Machine | undefined {
  return BY_EXT.get(ext.toLowerCase());
}

export function byFolderHint(folderName: string): Machine | undefined {
  return BY_HINT.get(normalizeFolderName(folderName));
}

export function normalizeFolderName(folderName: string): string {
  return folderName
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}
