import { describe, test, expect } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readZipEntries, ZipReadError } from "../../src/util/zip.ts";
import {
  buildSingleEntryZipStub,
  buildZipStub,
} from "../fixtures/zip/build-zip-stub.ts";

async function withZipFile<T>(
  bytes: Uint8Array,
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "nero-zip-"));
  try {
    const path = join(dir, "fixture.zip");
    await writeFile(path, bytes);
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("readZipEntries", () => {
  test("reads CRC-32, size, and filename from a single-entry zip", async () => {
    const body = new TextEncoder().encode("hello-rom-bytes");
    const expectedCrc = (Bun.hash.crc32(body) >>> 0)
      .toString(16)
      .padStart(8, "0");
    const buf = buildSingleEntryZipStub("Game (USA).sfc", body);

    const entries = await withZipFile(buf, readZipEntries);

    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.name).toBe("Game (USA).sfc");
    expect(entry.extension).toBe("sfc");
    expect(entry.uncompressedSize).toBe(body.length);
    expect(entry.crc32).toBe(expectedCrc);
    expect(entry.isDirectory).toBe(false);
  });

  test("preserves entry order and reports isDirectory for trailing slashes", async () => {
    const buf = buildZipStub([
      { name: "set/", body: new Uint8Array() },
      { name: "set/a.bin", body: new Uint8Array([1, 2, 3]) },
      { name: "set/b.bin", body: new Uint8Array([4, 5, 6, 7]) },
    ]);

    const entries = await withZipFile(buf, readZipEntries);

    expect(entries.map((e) => e.name)).toEqual([
      "set/",
      "set/a.bin",
      "set/b.bin",
    ]);
    expect(entries[0]!.isDirectory).toBe(true);
    expect(entries[1]!.isDirectory).toBe(false);
    expect(entries[2]!.uncompressedSize).toBe(4);
  });

  test("CRC-32 from header matches Bun.hash.crc32 on the body bytes", async () => {
    // Spot-check: this is the property that lets the classifier do CRC32
    // lookups without ever decompressing the inner ROM.
    const body = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42, 0x42]);
    const buf = buildSingleEntryZipStub("rom.bin", body);
    const expected = (Bun.hash.crc32(body) >>> 0)
      .toString(16)
      .padStart(8, "0");

    const entries = await withZipFile(buf, readZipEntries);

    expect(entries[0]!.crc32).toBe(expected);
  });

  test("rejects files that do not contain an EOCD record", async () => {
    const garbage = new TextEncoder().encode("this is not a zip file");

    await expect(withZipFile(garbage, readZipEntries)).rejects.toMatchObject({
      kind: "not-zip",
    } satisfies Pick<ZipReadError, "kind">);
  });

  test("rejects zips that advertise Zip64 sentinel values", async () => {
    const buf = buildSingleEntryZipStub("rom.gba", new Uint8Array([1, 2, 3]));
    // Patch the EOCD's CD offset to the 0xffffffff sentinel.
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const eocdOffset = buf.length - 22;
    view.setUint32(eocdOffset + 16, 0xffffffff, true);

    await expect(withZipFile(buf, readZipEntries)).rejects.toMatchObject({
      kind: "unsupported-zip64",
    } satisfies Pick<ZipReadError, "kind">);
  });

  test("rejects truncated archives where the central directory is short", async () => {
    const buf = buildSingleEntryZipStub("rom.gba", new Uint8Array(8));
    // Lop off the central directory + EOCD entirely.
    const truncated = buf.slice(0, 30 + 7); // local header + part of body

    await expect(withZipFile(truncated, readZipEntries)).rejects.toBeInstanceOf(
      ZipReadError,
    );
  });
});
