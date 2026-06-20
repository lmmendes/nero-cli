# Nero

A read-only command-line ROM library cataloguer. Point it at a folder and it
writes a `CATALOG.md` listing every game grouped by emulated console — without
ever modifying your files and without making network requests.

Supported consoles (v1.1): NES, SNES, Game Boy / Color / Advance, Nintendo
64, GameCube, Wii, Wii U, Mega Drive / Genesis, Master System, Game Gear,
Sega Saturn, SNK Neo Geo, PlayStation 1 / 2 / 3.

## Trust statement

- `nero scan` **never modifies your library files** (no moves, copies, renames,
  or deletes).
- `nero scan`, `nero db status`, `nero db path`, and
  `nero db sync --list-sources` **make zero outbound network requests**.
- The only Nero commands that reach the network are `nero db update` and
  `nero db sync`, and only when you run them explicitly.
- All outbound URLs are **HTTPS-only** and are announced on stderr (as
  `GET <url>`) **before** the request is dispatched — including each
  redirect hop. No silent network activity, ever.

## Quick start

If you use [mise](https://mise.jdx.dev/) (recommended), the project pins
Bun in `mise.toml`:

```bash
mise install   # one-time: installs the pinned Bun version
```

Otherwise install Bun ≥ 1.3 yourself ([instructions](https://bun.sh/docs/installation)).

```bash
bun install

# Build the standalone executable (optional but recommended).
bun run build

# Catalog a library. Writes <folder>/CATALOG.md.
./nero scan ~/Roms

# (Optional) populate the local hash database for canonical identification.
./nero db update --from ./tests/fixtures/dats/nointro-mini.dat
./nero db status      # see size, entry counts, and imported sources
./nero db path        # see where Nero stores its hash database

# Or pull DATs automatically from the built-in HTTPS-only manifest.
./nero db sync --list-sources   # offline audit of every URL nero would fetch
./nero db sync                  # bootstrap (or refresh) every machine
./nero db sync --machine snes   # selective refresh of a single machine
```

## Where to get DAT files

Nero ships with no built-in DAT sources — `db update` only fetches what
you explicitly ask for. Free, public DAT collections include:

- **No-Intro** — <https://datomatic.no-intro.org/index.php?page=download>.
  Cartridge consoles: NES, SNES, Game Boy / Color / Advance, Nintendo 64,
  Mega Drive / Genesis, Master System, Game Gear. Best starting point for
  v1.
- **Redump** — <http://redump.org/downloads/>. Disc-based consoles:
  PlayStation 1, Saturn, Dreamcast, etc. Best for the PS1 entries Nero
  v1 supports.
- **TOSEC** — <https://www.tosecdev.org/downloads>. A broader software
  preservation catalog if No-Intro / Redump don't have what you need.

Download a DAT (Logiqx XML or libretro RDB) for one machine and run:

```bash
./nero db update --from ~/Downloads/Nintendo\ -\ NES.dat
./nero db update --from ~/Downloads/Nintendo\ -\ Game\ Boy.rdb
```

Nero auto-detects the format from the file extension (`.dat` / `.xml`
→ Logiqx XML; `.rdb` → libretro RDB) and falls back to magic-byte
sniffing. If the DAT's header doesn't include a Nero-recognised
machine name, override it with `--machine` (e.g. `--machine snes`).

If you don't build the binary, you can run Nero directly via Bun:

```bash
bun run src/index.ts scan ~/Roms
```

## Automated DAT sync

`nero db sync` pulls game-hash databases from a built-in, **HTTPS-only**
source manifest (the [libretro-database](https://github.com/libretro/libretro-database)
mirror) and imports them through the same pipeline as `nero db update`.
Re-syncs use HTTP conditional GETs (`ETag` / `Last-Modified`), so
subsequent runs typically transfer only a few hundred bytes per source.

The manifest serves libretro's binary `.rdb` format — the only
upstream that has full coverage of Nero's v1 console set with stable
URLs. The importer auto-detects whichever format `db update --from
<path>` is given (`.rdb` → libretro RDB; `.dat` / `.xml` → Logiqx XML),
so you can keep using your existing No-Intro / Redump XML DATs.

- Run `nero db sync --list-sources` to **audit every URL offline**
  (zero network requests).
- Every outbound URL — including each redirect hop — is announced on
  stderr as `GET <url>` **before** the request is dispatched.
- Up to 5 redirect hops are followed; any non-`https://` redirect aborts
  that source with a clear error and the rest of the sync continues.
- `--machine <canonical>` (e.g. `--machine snes`) refreshes a single
  machine; unknown values exit with code 2 **before** any network call.
- Running two `nero db sync` invocations at once is safe: the second
  observes a PID-based lock and exits with code 2.

```bash
./nero db sync --list-sources
./nero db sync --machine snes
./nero db sync                # full refresh; cheap on subsequent runs
```

## What's in the catalog

`CATALOG.md` is a deterministic, version-controllable markdown file with:

- One H2 section per detected console, alphabetically ordered.
- A bullet list of identified game titles under each console (also
  alphabetical).
- An "Unidentified" section for files Nero couldn't classify.
- A "Mixed Placements" section listing files whose **detected** console differs
  from the **folder** they live in (for example, a SNES file inside an `NES/`
  folder). Nero never moves these files; it just reports them.
- A "Summary" section with totals.

## Development

```bash
bun test          # unit + integration suite
bun run typecheck # strict TypeScript with exactOptionalPropertyTypes
bun fmt           # format
bun run verify    # run all of the above
```

Specifications and design documents for this feature live under
`specs/001-scan-roms/`. Project principles are in
`.specify/memory/constitution.md`.
