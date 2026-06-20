const ROOT_HELP = `nero — read-only ROM library catalog

USAGE:
    nero <subcommand> [options]

SUBCOMMANDS:
    scan <folder>             Scan a library and write CATALOG.md.
                              Strictly read-only and offline.
    db sync                   Download and import public DAT files from
                              the built-in HTTPS-only manifest.
    db update [--from <p>]    Refresh the local hash database from a
                              single DAT (file path or URL).
    db status                 Show database size, entry counts, and
                              imported sources.
    db path                   Print the local hash database path.
    help [subcommand]         Show help for a subcommand.

'scan' never modifies your library files and never makes network
requests. 'db sync' and 'db update' are the only commands that touch
the network, and only on explicit invocation. All outbound URLs are
HTTPS-only. Run 'nero <subcommand> --help' for details.
`;

const SCAN_HELP = `nero scan — write CATALOG.md for a ROM library

USAGE:
    nero scan <folder> [--verbose | --quiet]

ARGUMENTS:
    <folder>    Path to the library root. Must exist and be readable.

OPTIONS:
    -v, --verbose   Print every classified file (path → console).
    -q, --quiet     Suppress progress output. Errors and the final
                    'wrote catalog: <path>' line on stdout are still printed.
    -h, --help      Show this help.

PROGRESS OUTPUT (stderr):
    On a TTY, Nero shows a live counter that updates in place. When stderr
    is piped or redirected, Nero prints a status line every 100 files so
    logs stay readable. stdout is never touched until the final
    'wrote catalog: <path>' line.

BEHAVIOUR:
    • Reads every regular file under <folder> recursively.
    • Classifies each file (hash DB first when populated, filename fallback).
    • Detects 'mixed placements' — files inside a console-named folder that
      disagree with the file's own classification.
    • Writes a single CATALOG.md at the supplied folder root, atomically.
    • Never modifies any of your ROM files.
    • Never makes outbound network requests.

EXIT CODES:
    0  catalog written, no warnings
    1  catalog written, one or more files were skipped or warned about
    2  fatal error (invalid arguments, catalog could not be written)
`;

const DB_UPDATE_HELP = `nero db update — refresh the local hash database

USAGE:
    nero db update --from <path-or-url> [--machine <canonical>]

OPTIONS:
    --from <path-or-url>   Local DAT file path OR an https:// URL.
                           Logiqx XML (.dat / .xml) and libretro RDB
                           (.rdb) are both supported; the format is
                           auto-detected from the file extension and
                           magic bytes.
    --machine <canonical>  Override the machine inferred from the DAT
                           header. One of: nes, snes, gb, gbc, gba,
                           n64, gamecube, wii, wiiu, genesis, sms, gg,
                           saturn, neogeo, ps1, ps2, ps3. Required for
                           .rdb files (RDB has no header.name field).
    -h, --help             Show this help.

WHERE TO GET DAT FILES:
    Nero ships no bundled DAT sources but 'db sync' knows about a
    curated HTTPS-only manifest backed by libretro-database. Public,
    free options for ad-hoc imports include:

    • No-Intro    https://datomatic.no-intro.org/index.php?page=download
                  Cartridge consoles: NES, SNES, GB/GBC/GBA, N64, Genesis,
                  Master System, Game Gear, …  (Logiqx XML.)
    • Redump      http://redump.org/downloads/
                  Disc-based consoles: PS1, Saturn, Dreamcast, …
    • TOSEC       https://www.tosecdev.org/downloads
                  Broad software preservation catalog.
    • libretro    https://github.com/libretro/libretro-database/tree/master/rdb
                  Pre-compiled .rdb files used by 'db sync'.

    Download a DAT for one machine, then:
        nero db update --from ~/Downloads/Nintendo\\ -\\ NES.dat
        nero db update --from ~/Downloads/Nintendo\\ -\\ Game\\ Boy.rdb --machine gb

NOTES:
    • This is the ONLY Nero command that makes outbound network requests.
    • The import is atomic: a failure leaves the previous DB state intact.
    • Run 'nero db path'   to see where Nero stores the database.
    • Run 'nero db status' to see what's currently imported.
`;

const DB_STATUS_HELP = `nero db status — show database size and imported sources

USAGE:
    nero db status

OPTIONS:
    -h, --help  Show this help.

OUTPUT:
    Prints, on stdout:
      • The database path and on-disk size.
      • Total ROM-hash entries and unique (machine, title) game count.
      • The most recent import timestamp.
      • Per-source breakdown (one line per imported DAT).

    If the database is missing or empty, points the user at
    'nero db update --from <path-or-url>' or 'nero db sync'.

NOTES:
    Run 'nero db sync --list-sources' to inspect — entirely offline —
    every URL Nero would fetch on the next sync.
`;

const DB_SYNC_HELP = `nero db sync — download and import public DAT files

USAGE:
    nero db sync [--machine <canonical>] [--list-sources]
                 [--verbose | --quiet]
    nero db sync --help

OPTIONS:
    --machine <canonical>   Restrict the sync to one machine. Run
                            'nero db sync --list-sources' to see the
                            full list. Unknown values exit 2 with no
                            network calls; values on the manifest
                            skip-list (e.g. 'wiiu') exit 2 with the
                            documented reason.
    --list-sources          Print the built-in source manifest
                            (machine, label, URL) to stdout and
                            exit 0. Makes ZERO network requests.
    -v, --verbose           Verbose progress.
    -q, --quiet             Suppress non-failure stderr output.
    -h, --help              Show this help.

NETWORK BEHAVIOUR:
    • Every outbound URL — including each redirect hop — is
      announced on stderr (as 'GET <url>') BEFORE the request
      is dispatched. No silent network activity.
    • All outbound URLs are HTTPS-only. Non-https:// schemes are
      rejected at validation time. Redirects to non-https:// URLs
      abort that source with a clear error.
    • Up to 5 redirect hops per source.
    • Sequential per-source fetch (polite to upstream mirrors).
    • Conditional GETs (ETag / Last-Modified) make re-syncs cheap.

OUTPUT:
    A per-source progress line on stderr, e.g.
        [snes] 200 OK, 1.2 MB, +312 entries
        [nes]  304 unchanged
        [gba]  failed: <reason>
    Final summary on stdout (and stderr) of the form:
        synced 9/10 sources (1 unchanged, 8 updated, 1 failed);
        imported 1,254 new entries (db now contains 12,345 entries)

EXIT CODES:
    0  every source succeeded or was unchanged
    1  some sources failed but at least one succeeded/unchanged
    2  fatal error before any source could be processed (invalid
       arguments, lock contention, no writable data dir)

NOTES:
    • This and 'nero db update' are the only Nero commands that
      make outbound network requests, and only on explicit
      invocation.
    • Run 'nero db sync --list-sources' to audit URLs offline.
    • Run 'nero db status' afterwards to inspect what was imported.
`;

const DB_PATH_HELP = `nero db path — print the local hash database path

USAGE:
    nero db path

OPTIONS:
    -h, --help  Show this help.

NOTES:
    Resolves the platform-appropriate user data directory:
      Linux:   $XDG_DATA_HOME/nero/hashes.db (or ~/.local/share/nero/hashes.db)
      macOS:   ~/Library/Application Support/nero/hashes.db
      Windows: %APPDATA%/nero/hashes.db
`;

export function printRootHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(ROOT_HELP);
}

export function printScanHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(SCAN_HELP);
}

export function printDbUpdateHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(DB_UPDATE_HELP);
}

export function printDbSyncHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(DB_SYNC_HELP);
}

export function printDbStatusHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(DB_STATUS_HELP);
}

export function printDbPathHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(DB_PATH_HELP);
}
