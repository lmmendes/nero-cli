/**
 * Synthesize a libretro `.rdb` file body for tests.
 *
 * The on-disk layout produced here mirrors the upstream layout (see
 * `src/db/rdb-parser.ts` and `specs/002-db-sync/research.md` R10):
 *
 *   +---------------------+
 *   | "RARCHDB\0"         |  8 bytes
 *   | metadata_offset BE  |  uint64 (offset to nil sentinel)
 *   +---------------------+
 *   | <records>           |  one msgpack map per game
 *   +---------------------+
 *   | nil byte (0xc0)     |  end-of-records sentinel
 *   +---------------------+
 *   | { "count": N } map  |  metadata block
 *   +---------------------+
 *
 * The records are encoded with the same `@msgpack/msgpack` library
 * Nero uses to decode them, so this helper doubles as a round-trip
 * sanity check for the parser.
 *
 * Hash fields (`crc`, `md5`, `sha1`) are taken as lowercase hex
 * strings and re-encoded as MessagePack `bin` (raw bytes), exactly
 * how libretro's `dat_converter` writes them.
 */

import { encode } from "@msgpack/msgpack";

export interface StubRdbEntry {
  readonly name: string;
  readonly romName?: string;
  readonly size?: number;
  readonly crc?: string; // 8-char lowercase hex
  readonly md5?: string; // 32-char lowercase hex
  readonly sha1?: string; // 40-char lowercase hex
  readonly serial?: string;
  readonly region?: string;
}

const RARCHDB_MAGIC = new Uint8Array([
  0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00,
]);
const NIL_BYTE = 0xc0;

export function buildRdbStub(entries: readonly StubRdbEntry[]): Uint8Array {
  const recordChunks: Uint8Array[] = [];
  for (const entry of entries) {
    const map: Record<string, unknown> = { name: entry.name };
    if (entry.romName !== undefined) map["rom_name"] = entry.romName;
    if (entry.size !== undefined) map["size"] = entry.size;
    if (entry.crc !== undefined) map["crc"] = hexToBytes(entry.crc);
    if (entry.md5 !== undefined) map["md5"] = hexToBytes(entry.md5);
    if (entry.sha1 !== undefined) map["sha1"] = hexToBytes(entry.sha1);
    if (entry.serial !== undefined) map["serial"] = entry.serial;
    if (entry.region !== undefined) map["region"] = entry.region;
    recordChunks.push(encode(map));
  }

  const recordsTotalLen = recordChunks.reduce((acc, c) => acc + c.length, 0);
  const headerLen = RARCHDB_MAGIC.length + 8;
  const metadataOffset = headerLen + recordsTotalLen;

  const metadataBlock = encode({ count: entries.length });
  const total = headerLen + recordsTotalLen + 1 /* nil */ + metadataBlock.length;
  const out = new Uint8Array(total);

  out.set(RARCHDB_MAGIC, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setBigUint64(8, BigInt(metadataOffset), false);

  let cursor = headerLen;
  for (const chunk of recordChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  out[cursor] = NIL_BYTE;
  cursor += 1;
  out.set(metadataBlock, cursor);

  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const norm = hex.toLowerCase().replace(/[^0-9a-f]/g, "");
  if (norm.length % 2 !== 0) {
    throw new Error(`hex string of odd length: ${hex}`);
  }
  const out = new Uint8Array(norm.length / 2);
  for (let i = 0; i < norm.length; i += 2) {
    const byte = parseInt(norm.slice(i, i + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`invalid hex byte at index ${i}: ${hex}`);
    }
    out[i / 2] = byte;
  }
  return out;
}

/**
 * Convenience: build a 1-game RDB stub keyed off a machine label.
 *
 * Used by integration tests that just want a "minimum non-empty"
 * RDB body per machine without caring about specific hashes.
 */
export function buildSingleEntryRdbStub(machine: string): Uint8Array {
  // Deterministic, machine-distinct hashes so a bad cross-wire mock
  // shows up as a row with the wrong source/title.
  const seed = Array.from(machine).reduce(
    (acc, c) => (acc * 31 + c.charCodeAt(0)) >>> 0,
    0xdeadbeef >>> 0,
  );
  const fill = (n: number, byte: number): string =>
    byte.toString(16).padStart(2, "0").repeat(n);
  return buildRdbStub([
    {
      name: `Manifest ${machine.toUpperCase()} Game (USA)`,
      romName: `Manifest ${machine.toUpperCase()} Game (USA).${machine}`,
      size: 64,
      crc: fill(4, seed & 0xff),
      md5: fill(16, (seed >>> 8) & 0xff),
      sha1: fill(20, (seed >>> 16) & 0xff),
    },
  ]);
}
