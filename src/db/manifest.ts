/**
 * Built-in source manifest for `nero db sync`.
 *
 * Every entry MUST use the `https://` URL scheme (see FR-024 in
 * specs/002-db-sync/spec.md and the manifest invariants enforced by
 * tests/unit/manifest.test.ts).
 *
 * v2 sources the libretro-database GitHub mirror — a community-mirrored,
 * freely redistributable collection of game-ROM hash databases for the
 * v1 machine taxonomy.
 *
 * Format pivot (Phase 7, 2026-06-20): the manifest now points at the
 * mirror's `/master/rdb/` folder (libretro's binary `RARCHDB` +
 * MessagePack format) instead of `/master/dat/`. Rationale (full
 * details in specs/002-db-sync/research.md R10): the `/dat/` folder
 * carries only ~50 esoteric/homebrew titles; the v1-machine
 * coverage Nero needs lives exclusively under `/rdb/`.
 *
 * v1.1 expansion (2026-06-20): seven additional machines added to
 * Nero's taxonomy — gamecube, wii, wiiu, saturn, neogeo, ps2, ps3.
 * Six map to libretro RDB sources here; Wii U has no upstream RDB
 * on the libretro mirror and is on {@link MANIFEST_SKIP_LIST}.
 *
 * v1.2 (2026-06-20): Sega Dreamcast added alongside zip-aware
 * scanning — the Dreamcast RDB carries CRC + serial values which
 * the classifier can use for inner-CRC32 lookups on zipped images.
 *
 * v1.3 (2026-06-20): umbrella `arcade` machine sourced from
 * libretro's `MAME.rdb`. CPS-1/CPS-2/CPS-3/Neo Geo arcade zips have
 * their *whole-zip* SHA-1/CRC-32 stored in the dat (unlike No-Intro
 * cartridge dats, which hash the inner ROM). MAME.rdb chosen over
 * FBNeo's variant because real-world ROM sets (verified against
 * the maintainer's library) match MAME's 31/33 vs FBNeo's 0/33.
 *
 * Users can audit these URLs at any time without making a network
 * request via `nero db sync --list-sources` and can always override
 * any single source via `nero db update --from <url-or-path>`.
 *
 * Adding, removing, or changing a manifest entry is a code change
 * with a corresponding test update — see
 * specs/002-db-sync/contracts/source-manifest.md.
 */

export interface ManifestEntry {
  /** Canonical machine name; must match a `Machine.canonical` from `src/core/machines.ts`. */
  readonly machine: string;
  /** Human-readable label used in `--list-sources` output. */
  readonly label: string;
  /** HTTPS URL of the upstream DAT file (the cache key for conditional GETs). */
  readonly url: string;
  /** DAT format identifier; v2 ships two: Logiqx XML and libretro RDB. */
  readonly format: "logiqx-xml" | "rdb";
}

/**
 * One machine known to Nero's taxonomy that is INTENTIONALLY absent
 * from {@link MANIFEST}, with a reason. Used by:
 *   - `tests/unit/manifest.test.ts` invariants (every taxonomy machine
 *     is in MANIFEST or MANIFEST_SKIP_LIST, never both),
 *   - `nero db sync --machine <m>` (clear error when `m` is on the
 *     skip-list, instead of "no sources to sync"),
 *   - `nero db sync --list-sources` (footer note so users see what's
 *     missing and why).
 */
export interface ManifestSkipEntry {
  readonly machine: string;
  readonly reason: string;
}

const LIBRETRO_RDB_BASE =
  "https://raw.githubusercontent.com/libretro/libretro-database/master/rdb";

export const MANIFEST: readonly ManifestEntry[] = [
  {
    machine: "nes",
    label: "Nintendo Entertainment System (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Nintendo Entertainment System.rdb`,
    format: "rdb",
  },
  {
    machine: "snes",
    label: "Super Nintendo (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Super Nintendo Entertainment System.rdb`,
    format: "rdb",
  },
  {
    machine: "gb",
    label: "Game Boy (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Game Boy.rdb`,
    format: "rdb",
  },
  {
    machine: "gbc",
    label: "Game Boy Color (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Game Boy Color.rdb`,
    format: "rdb",
  },
  {
    machine: "gba",
    label: "Game Boy Advance (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Game Boy Advance.rdb`,
    format: "rdb",
  },
  {
    machine: "n64",
    label: "Nintendo 64 (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Nintendo 64.rdb`,
    format: "rdb",
  },
  {
    machine: "genesis",
    label: "Mega Drive / Genesis (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sega - Mega Drive - Genesis.rdb`,
    format: "rdb",
  },
  {
    machine: "sms",
    label: "Master System (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sega - Master System - Mark III.rdb`,
    format: "rdb",
  },
  {
    machine: "gg",
    label: "Game Gear (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sega - Game Gear.rdb`,
    format: "rdb",
  },
  {
    machine: "ps1",
    label: "PlayStation (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sony - PlayStation.rdb`,
    format: "rdb",
  },
  // v1.1 expansion (2026-06-20): six new entries on the libretro
  // mirror; Wii U has no RDB upstream and is on MANIFEST_SKIP_LIST.
  {
    machine: "gamecube",
    label: "Nintendo GameCube (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - GameCube.rdb`,
    format: "rdb",
  },
  {
    machine: "wii",
    label: "Nintendo Wii (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Nintendo - Wii.rdb`,
    format: "rdb",
  },
  {
    machine: "saturn",
    label: "Sega Saturn (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sega - Saturn.rdb`,
    format: "rdb",
  },
  {
    machine: "neogeo",
    label: "SNK Neo Geo (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/SNK - Neo Geo.rdb`,
    format: "rdb",
  },
  {
    machine: "ps2",
    label: "PlayStation 2 (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sony - PlayStation 2.rdb`,
    format: "rdb",
  },
  {
    machine: "ps3",
    label: "PlayStation 3 (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sony - PlayStation 3.rdb`,
    format: "rdb",
  },
  // v1.2 (2026-06-20): Dreamcast taxonomy entry; libretro mirrors a
  // Dreamcast RDB but it carries CRC + serial only (no SHA-1 / MD-5),
  // which is enough for zip-aware CRC32 identification but won't help
  // for full-file disc-image hashing.
  {
    machine: "dreamcast",
    label: "Sega Dreamcast (libretro RDB)",
    url: `${LIBRETRO_RDB_BASE}/Sega - Dreamcast.rdb`,
    format: "rdb",
  },
  // v1.3 (2026-06-20): arcade umbrella sourced from libretro's
  // `MAME.rdb` (~52,617 entries with full SHA-1/MD-5/CRC-32). All
  // arcade entries land on the `arcade` machine; the classifier
  // refines to cps1/cps2/cps3/neogeo via folder-hint substitution
  // when applicable. See `ARCADE_UMBRELLA_SUBMACHINES` in
  // `src/core/machines.ts`.
  {
    machine: "arcade",
    label: "Arcade (libretro MAME RDB)",
    url: `${LIBRETRO_RDB_BASE}/MAME.rdb`,
    format: "rdb",
  },
];

/**
 * Machines in the v1 taxonomy that are intentionally NOT in MANIFEST.
 *
 * v1.1 expansion (2026-06-20): the libretro-database mirror does not
 * publish a Wii U `.rdb` file; only Wii has one. Users with a Wii U
 * DAT or RDB from another source can still import it via
 * `nero db update --from <path>`.
 */
export const MANIFEST_SKIP_LIST: readonly ManifestSkipEntry[] = [
  {
    machine: "wiiu",
    reason:
      "libretro-database has no Nintendo Wii U .rdb upstream as of 2026-06; " +
      "use `nero db update --from <path-to-local.dat-or-rdb>` if you have one.",
  },
  // v1.3 (2026-06-20): the Capcom Play System sub-machines don't have
  // their own per-board dats anywhere upstream — every arcade dat
  // (FBNeo, MAME, MAME 200X) is a flat aggregate. Hash entries land
  // on the `arcade` umbrella machine instead and the classifier
  // promotes them to cps{1,2,3} when a matching folder hint is
  // present (see `ARCADE_UMBRELLA_SUBMACHINES`).
  {
    machine: "cps1",
    reason:
      "no per-board dat upstream; arcade entries are imported via " +
      "`db sync --machine arcade` (libretro's MAME.rdb) and the scanner " +
      "promotes them to CPS-1 when files live under a `cps1/` folder.",
  },
  {
    machine: "cps2",
    reason:
      "no per-board dat upstream; arcade entries are imported via " +
      "`db sync --machine arcade` (libretro's MAME.rdb) and the scanner " +
      "promotes them to CPS-2 when files live under a `cps2/` folder.",
  },
  {
    machine: "cps3",
    reason:
      "no per-board dat upstream; arcade entries are imported via " +
      "`db sync --machine arcade` (libretro's MAME.rdb) and the scanner " +
      "promotes them to CPS-3 when files live under a `cps3/` folder.",
  },
];

/** Canonical `dat_source.id` for a manifest entry. */
export function manifestSourceId(machine: string): string {
  return `manifest:${machine}`;
}

/** Find a manifest entry by canonical machine name; returns undefined if absent. */
export function findManifestEntry(
  machine: string,
  manifest: readonly ManifestEntry[] = MANIFEST,
): ManifestEntry | undefined {
  return manifest.find((e) => e.machine === machine);
}
