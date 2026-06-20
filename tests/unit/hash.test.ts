import { describe, test, expect } from "bun:test";
import { computeHashesOfBytes, computeHashes } from "../../src/util/hash.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HELLO = new TextEncoder().encode("hello");
const EMPTY = new Uint8Array(0);

describe("computeHashesOfBytes", () => {
  test('"hello" matches known SHA-1, MD5, CRC32', () => {
    const h = computeHashesOfBytes(HELLO);
    expect(h.sha1).toBe("aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d");
    expect(h.md5).toBe("5d41402abc4b2a76b9719d911017c592");
    expect(h.crc32).toMatch(/^[0-9a-f]{8}$/);
    expect(h.crc32).toBe("3610a686");
  });

  test("empty input matches known hashes", () => {
    const h = computeHashesOfBytes(EMPTY);
    expect(h.sha1).toBe("da39a3ee5e6b4b0d3255bfef95601890afd80709");
    expect(h.md5).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(h.crc32).toBe("00000000");
  });

  test("output is always lowercase hex with stable length", () => {
    const h = computeHashesOfBytes(new Uint8Array([1, 2, 3]));
    expect(h.sha1).toMatch(/^[0-9a-f]{40}$/);
    expect(h.md5).toMatch(/^[0-9a-f]{32}$/);
    expect(h.crc32).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("computeHashes (file)", () => {
  test("hashes the file's bytes (matches buffer hashes)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nero-hash-"));
    const path = join(dir, "x.bin");
    await writeFile(path, "hello");
    try {
      const fromFile = await computeHashes(path);
      const fromBytes = computeHashesOfBytes(HELLO);
      expect(fromFile).toEqual(fromBytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
