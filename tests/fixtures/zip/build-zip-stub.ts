// Build minimal "stored" (compression method 0) ZIP archives in memory for
// tests against `src/util/zip.ts`. Stored mode keeps body bytes identical
// to the source bytes, which makes the writer trivial:
//
//   [Local File Header + filename + body] * N
//   [Central Directory Header + filename] * N
//   [End of Central Directory Record]
//
// We compute CRC-32 with `Bun.hash.crc32` so the produced archives are
// byte-for-byte valid: `unzip -lv` on the resulting buffer matches the
// metadata we passed in.

const SIG_LOCAL = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_EOCD = 0x06054b50;

export interface StubZipEntry {
  /** UTF-8 filename within the archive (forward-slash separated). */
  readonly name: string;
  /** Raw body bytes; stored uncompressed. Use empty Uint8Array for dirs. */
  readonly body: Uint8Array;
}

export function buildZipStub(entries: readonly StubZipEntry[]): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let runningOffset = 0;

  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.name);
    const crc32 = Bun.hash.crc32(entry.body) >>> 0;
    const size = entry.body.length;
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lhView = new DataView(localHeader.buffer);
    lhView.setUint32(0, SIG_LOCAL, true);
    lhView.setUint16(4, 20, true); // version needed (2.0 = "deflate" capable)
    lhView.setUint16(6, 0, true); // general purpose flags
    lhView.setUint16(8, 0, true); // compression method = stored
    lhView.setUint16(10, 0, true); // mod time
    lhView.setUint16(12, 0, true); // mod date
    lhView.setUint32(14, crc32, true);
    lhView.setUint32(18, size, true); // compressed = uncompressed (stored)
    lhView.setUint32(22, size, true);
    lhView.setUint16(26, nameBytes.length, true);
    lhView.setUint16(28, 0, true); // extra field length
    localHeader.set(nameBytes, 30);

    const localOffset = runningOffset;
    localChunks.push(localHeader, entry.body);
    runningOffset += localHeader.length + size;

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cdHeader.buffer);
    cdView.setUint32(0, SIG_CD, true);
    cdView.setUint16(4, 20, true); // version made by
    cdView.setUint16(6, 20, true); // version needed
    cdView.setUint16(8, 0, true); // flags
    cdView.setUint16(10, 0, true); // compression
    cdView.setUint16(12, 0, true); // mod time
    cdView.setUint16(14, 0, true); // mod date
    cdView.setUint32(16, crc32, true);
    cdView.setUint32(20, size, true);
    cdView.setUint32(24, size, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint16(30, 0, true); // extra field length
    cdView.setUint16(32, 0, true); // comment length
    cdView.setUint16(34, 0, true); // disk number start
    cdView.setUint16(36, 0, true); // internal file attributes
    cdView.setUint32(38, 0, true); // external file attributes
    cdView.setUint32(42, localOffset, true);
    cdHeader.set(nameBytes, 46);

    cdChunks.push(cdHeader);
  }

  const cdOffset = runningOffset;
  const cdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, SIG_EOCD, true);
  eocdView.setUint16(4, 0, true); // disk number
  eocdView.setUint16(6, 0, true); // disk where CD starts
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true); // comment length

  return concat([...localChunks, ...cdChunks, eocd]);
}

/** Convenience: build a single-entry zip with the given name and body. */
export function buildSingleEntryZipStub(
  name: string,
  body: Uint8Array | string,
): Uint8Array {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return buildZipStub([{ name, body: bytes }]);
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
