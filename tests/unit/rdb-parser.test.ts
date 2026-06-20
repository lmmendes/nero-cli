import { describe, test, expect } from "bun:test";
import { encode } from "@msgpack/msgpack";
import { parseRdb, RdbParseError } from "../../src/db/rdb-parser.ts";
import {
  buildRdbStub,
  type StubRdbEntry,
} from "../fixtures/manifest/build-rdb-stub.ts";

describe("parseRdb (libretro RDB binary parser)", () => {
  test("yields one record per game and stops at the nil sentinel", () => {
    const entries: readonly StubRdbEntry[] = [
      {
        name: "Super Mario Bros. (USA)",
        romName: "Super Mario Bros. (USA).nes",
        size: 40_960,
        crc: "deadbeef",
        md5: "00112233445566778899aabbccddeeff",
        sha1: "0123456789abcdef0123456789abcdef01234567",
      },
      {
        name: "Test Game (Europe)",
        crc: "cafef00d",
        md5: "0102030405060708090a0b0c0d0e0f10",
        sha1: "feedfacecafe1111feedfacecafe2222feedface",
      },
    ];
    const buf = buildRdbStub(entries);
    const out = Array.from(parseRdb(buf));
    expect(out.length).toBe(2);
    expect(out[0]?.title).toBe("Super Mario Bros. (USA)");
    expect(out[0]?.crc32).toBe("deadbeef");
    expect(out[0]?.md5).toBe("00112233445566778899aabbccddeeff");
    expect(out[0]?.sha1).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(out[0]?.size).toBe(40_960);
    expect(out[1]?.title).toBe("Test Game (Europe)");
    expect(out[1]?.region).toBeUndefined();
  });

  test("rejects buffers shorter than the header", () => {
    expect(() => Array.from(parseRdb(new Uint8Array(3)))).toThrow(RdbParseError);
  });

  test("rejects buffers with the wrong magic prefix", () => {
    const buf = new Uint8Array(32);
    buf.set([0x4e, 0x45, 0x52, 0x4f, 0x44, 0x42, 0x00, 0x00], 0); // "NERODB"
    expect(() => Array.from(parseRdb(buf))).toThrow(RdbParseError);
  });

  test("rejects metadata_offset outside the file", () => {
    const buf = new Uint8Array(32);
    buf.set([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00], 0); // "RARCHDB\0"
    // metadata_offset = 9999999 (way past EOF)
    new DataView(buf.buffer).setBigUint64(8, 9_999_999n, false);
    expect(() => Array.from(parseRdb(buf))).toThrow(RdbParseError);
  });

  test("rejects metadata_offset before the records start", () => {
    const buf = new Uint8Array(32);
    buf.set([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00], 0);
    new DataView(buf.buffer).setBigUint64(8, 4n, false);
    expect(() => Array.from(parseRdb(buf))).toThrow(RdbParseError);
  });

  test("decodes hash bytes to lowercase hex regardless of byte case", () => {
    // crc bytes: 0xAA 0xBB 0xCC 0xDD → "aabbccdd"
    const buf = buildRdbStub([
      {
        name: "Hash Casing Sanity",
        crc: "AABBCCDD",
        md5: "FFEEDDCCBBAA99887766554433221100",
        sha1: "FFEEDDCCBBAA99887766554433221100AABBCCDD",
      },
    ]);
    const [rec] = Array.from(parseRdb(buf));
    expect(rec?.crc32).toBe("aabbccdd");
    expect(rec?.md5).toBe("ffeeddccbbaa99887766554433221100");
    expect(rec?.sha1).toBe("ffeeddccbbaa99887766554433221100aabbccdd");
  });

  test("ignores hash fields with the wrong byte length", () => {
    const truncated = new Uint8Array([0xa0, 0xa0, 0xa0]); // only 3 bytes
    const map = encode({ name: "Wrong Length", crc: truncated });
    const total = 16 + map.length + 1 + encode({ count: 1 }).length;
    const buf = new Uint8Array(total);
    buf.set([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00], 0);
    new DataView(buf.buffer).setBigUint64(8, BigInt(16 + map.length), false);
    buf.set(map, 16);
    buf[16 + map.length] = 0xc0;
    buf.set(encode({ count: 1 }), 16 + map.length + 1);

    const [rec] = Array.from(parseRdb(buf));
    expect(rec?.title).toBe("Wrong Length");
    expect(rec?.crc32).toBeUndefined();
  });

  test("skips records that have no name or description", () => {
    const headerless = encode({ size: 1024 }); // no name, no description
    const named = encode({ name: "Has A Name", crc: bytes(0xde, 0xad, 0xbe, 0xef) });
    const metaOffset = 16 + headerless.length + named.length;
    const meta = encode({ count: 2 });
    const buf = new Uint8Array(metaOffset + 1 + meta.length);
    buf.set([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00], 0);
    new DataView(buf.buffer).setBigUint64(8, BigInt(metaOffset), false);
    buf.set(headerless, 16);
    buf.set(named, 16 + headerless.length);
    buf[metaOffset] = 0xc0;
    buf.set(meta, metaOffset + 1);

    const out = Array.from(parseRdb(buf));
    expect(out.length).toBe(1);
    expect(out[0]?.title).toBe("Has A Name");
  });

  test("accepts hash values stored as hex strings instead of bin", () => {
    // Defensive: some downstream tools might encode hashes as strings.
    const map = encode({
      name: "String Hash Variant",
      crc: "deadbeef",
      sha1: "01" + "23".repeat(19),
    });
    const metaOffset = 16 + map.length;
    const meta = encode({ count: 1 });
    const buf = new Uint8Array(metaOffset + 1 + meta.length);
    buf.set([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00], 0);
    new DataView(buf.buffer).setBigUint64(8, BigInt(metaOffset), false);
    buf.set(map, 16);
    buf[metaOffset] = 0xc0;
    buf.set(meta, metaOffset + 1);

    const [rec] = Array.from(parseRdb(buf));
    expect(rec?.crc32).toBe("deadbeef");
    expect(rec?.sha1).toBe("01" + "23".repeat(19));
  });
});

function bytes(...b: number[]): Uint8Array {
  return new Uint8Array(b);
}
