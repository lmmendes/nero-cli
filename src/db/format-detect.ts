/**
 * Detect a DAT file's format from its filename and/or magic bytes.
 *
 * Used by the importer when a caller (e.g. `nero db update --from
 * <path>`) doesn't supply an explicit `format` and we need to pick
 * between the two formats Nero supports today: Logiqx XML and
 * libretro RDB. See specs/002-db-sync/research.md R10 for the
 * decision rationale.
 *
 * Detection precedence:
 *   1. File extension (`.rdb` → 'rdb'; `.dat` / `.xml` → 'logiqx-xml')
 *   2. Magic bytes (`RARCHDB` prefix → 'rdb'; `<?xml` / `<datafile`
 *      prefix → 'logiqx-xml')
 *
 * Ambiguous input throws `UnknownDatFormatError` so callers can
 * report a user-facing message naming both possible overrides.
 */

export type DatFormat = "logiqx-xml" | "rdb";

export interface DetectInput {
  /** Optional URL whose pathname carries an extension. */
  readonly url?: string;
  /** Optional local filesystem path. Takes precedence over `url`. */
  readonly path?: string;
  /** Optional first ~32 bytes of the file body for magic-byte sniffing. */
  readonly head?: Uint8Array;
}

export class UnknownDatFormatError extends Error {
  readonly kind = "unknown-dat-format" as const;
  constructor(message: string) {
    super(message);
    this.name = "UnknownDatFormatError";
  }
}

const RARCHDB_PREFIX = [0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42] as const; // "RARCHDB"

/**
 * Pick a `DatFormat` for the given input.
 *
 * Throws `UnknownDatFormatError` if neither the extension nor the
 * magic bytes are conclusive.
 */
export function detectDatFormat(input: DetectInput): DatFormat {
  const fromExtension = formatFromPathOrUrl(input.path) ??
    formatFromPathOrUrl(input.url);
  if (fromExtension) return fromExtension;

  const fromMagic = formatFromMagicBytes(input.head);
  if (fromMagic) return fromMagic;

  throw new UnknownDatFormatError(
    "could not detect DAT format from extension or magic bytes; " +
      "supported formats are 'logiqx-xml' (.dat/.xml) and 'rdb' (.rdb)",
  );
}

function formatFromPathOrUrl(input: string | undefined): DatFormat | undefined {
  if (!input) return undefined;
  let pathname = input;
  if (input.includes("://")) {
    try {
      pathname = new URL(input).pathname;
    } catch {
      // fall through and treat as a path
    }
  }
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".rdb")) return "rdb";
  if (lower.endsWith(".dat") || lower.endsWith(".xml")) return "logiqx-xml";
  return undefined;
}

function formatFromMagicBytes(head: Uint8Array | undefined): DatFormat | undefined {
  if (!head || head.length === 0) return undefined;

  if (head.length >= RARCHDB_PREFIX.length) {
    let matchesRarchdb = true;
    for (let i = 0; i < RARCHDB_PREFIX.length; i++) {
      if (head[i] !== RARCHDB_PREFIX[i]) {
        matchesRarchdb = false;
        break;
      }
    }
    if (matchesRarchdb) return "rdb";
  }

  // Decode the first ~64 bytes as UTF-8 (lossy) and look for an XML
  // prologue or a Logiqx <datafile> root.
  const sniffLen = Math.min(head.length, 64);
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(head.subarray(0, sniffLen))
    .trimStart();
  if (text.startsWith("<?xml") || text.startsWith("<datafile")) {
    return "logiqx-xml";
  }

  return undefined;
}
