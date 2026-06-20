/**
 * libretro RDB file parser.
 *
 * RDB layout (see specs/002-db-sync/research.md R10 for the full
 * reference and the upstream C source at libretro/RetroArch
 * `libretro-db/libretrodb.c`):
 *
 *   +------------------------------------------------+
 *   | 0x00..0x07: "RARCHDB\0"          (8 bytes)     |
 *   | 0x08..0x0F: metadata_offset (uint64, BE)       |
 *   +------------------------------------------------+
 *   | <metadata_offset bytes of MessagePack records> |
 *   |   one map<str,value> per game,                 |
 *   |   terminated by a nil byte (0xc0)              |
 *   +------------------------------------------------+
 *   | metadata block: { "count": <uint> }            |
 *   +------------------------------------------------+
 *   | (optional) indexes -- ignored by Nero          |
 *   +------------------------------------------------+
 *
 * Hash fields (`crc`, `md5`, `sha1`) are stored as MessagePack `bin`
 * (raw bytes), not as hex strings. We convert to lowercase hex on
 * the way out so the SQLite write loop in `importer.ts` stays
 * format-agnostic.
 */

import { decodeMulti } from "@msgpack/msgpack";

/** A single normalised RDB record, ready to be fed to the importer. */
export interface RdbRecord {
  readonly title: string;
  readonly romName?: string;
  readonly size?: number;
  readonly crc32?: string;
  readonly md5?: string;
  readonly sha1?: string;
  readonly serial?: string;
  readonly region?: string;
}

export class RdbParseError extends Error {
  readonly kind = "rdb-parse-failed" as const;
  constructor(message: string) {
    super(message);
    this.name = "RdbParseError";
  }
}

const MAGIC_LEN = 8;
const HEADER_LEN = MAGIC_LEN + 8; // magic + uint64 metadata_offset
const RARCHDB_MAGIC = new Uint8Array([
  0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00, // "RARCHDB\0"
]);

/**
 * Parse an RDB buffer and yield one `RdbRecord` per game entry until
 * the nil sentinel. Throws `RdbParseError` on malformed input.
 *
 * Streaming-friendly: callers can `for ... of` and break early.
 */
export function* parseRdb(
  buf: Uint8Array,
): Generator<RdbRecord, void, undefined> {
  if (buf.length < HEADER_LEN) {
    throw new RdbParseError(
      `RDB file too short: ${buf.length} < ${HEADER_LEN} byte header`,
    );
  }
  for (let i = 0; i < MAGIC_LEN; i++) {
    if (buf[i] !== RARCHDB_MAGIC[i]) {
      throw new RdbParseError("missing RARCHDB magic header");
    }
  }

  // metadata_offset is a big-endian uint64. Records lie in
  // [HEADER_LEN, metadata_offset]; the byte at metadata_offset is the
  // nil sentinel terminating the record stream.
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const hi = view.getUint32(MAGIC_LEN, false);
  const lo = view.getUint32(MAGIC_LEN + 4, false);
  // JS numbers represent integers exactly up to 2^53; libretro RDBs
  // are well under 4 GB so a 32+32 bit split is safe.
  const metadataOffset = hi * 0x1_0000_0000 + lo;

  if (metadataOffset < HEADER_LEN) {
    throw new RdbParseError(
      `metadata_offset ${metadataOffset} points before records start`,
    );
  }
  if (metadataOffset >= buf.length) {
    throw new RdbParseError(
      `metadata_offset ${metadataOffset} >= file size ${buf.length}`,
    );
  }

  // Slice including the nil sentinel byte at metadata_offset; our
  // generator stops the moment decodeMulti yields `null`.
  const recordsBody = buf.subarray(HEADER_LEN, metadataOffset + 1);

  let iter: Iterator<unknown>;
  try {
    iter = decodeMulti(recordsBody)[Symbol.iterator]();
  } catch (e) {
    throw new RdbParseError(
      `MessagePack decode failed at record stream start: ${(e as Error).message}`,
    );
  }

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let next: IteratorResult<unknown>;
    try {
      next = iter.next();
    } catch (e) {
      throw new RdbParseError(
        `MessagePack decode failed mid-record: ${(e as Error).message}`,
      );
    }
    if (next.done) return;
    const value = next.value;
    if (value === null) return; // nil sentinel
    if (typeof value !== "object" || value === undefined) continue;
    if (Array.isArray(value)) continue;
    const m = value as Record<string, unknown>;
    const title =
      readUtf8Like(m["name"]) ?? readUtf8Like(m["description"]);
    if (!title) continue;
    const record: RdbRecord = {
      title,
      ...optionalField("romName", readUtf8Like(m["rom_name"])),
      ...optionalField("size", readNumber(m["size"])),
      ...optionalField("crc32", readHash(m["crc"], 4)),
      ...optionalField("md5", readHash(m["md5"], 16)),
      ...optionalField("sha1", readHash(m["sha1"], 20)),
      ...optionalField("serial", readUtf8Like(m["serial"])),
      ...optionalField("region", readUtf8Like(m["region"])),
    };
    yield record;
  }
}

function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

function readUtf8Like(v: unknown): string | undefined {
  if (typeof v === "string") {
    const s = v.trim();
    return s.length > 0 ? s : undefined;
  }
  if (v instanceof Uint8Array) {
    try {
      const s = new TextDecoder("utf-8", { fatal: false }).decode(v).trim();
      return s.length > 0 ? s : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

const HEX_CHARS = "0123456789abcdef";

function readHash(v: unknown, expectedLen: number): string | undefined {
  if (v instanceof Uint8Array) {
    if (v.length !== expectedLen) return undefined;
    let out = "";
    for (let i = 0; i < v.length; i++) {
      const b = v[i]!;
      out += HEX_CHARS[b >>> 4];
      out += HEX_CHARS[b & 0xf];
    }
    return out;
  }
  if (typeof v === "string") {
    const norm = v.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (norm.length === expectedLen * 2) return norm;
    return undefined;
  }
  return undefined;
}
