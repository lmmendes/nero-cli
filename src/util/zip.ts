// Minimal, dependency-free reader for the ZIP "central directory".
//
// Why this exists
// ---------------
// `nero scan` traditionally hashed the bytes Nero saw on disk. For a ROM
// that lives inside a `.zip` archive (No-Intro / TorrentZip distributions),
// hashing the archive itself never matches a DAT entry — DATs store the
// hash of the *inner* uncompressed ROM. We need the inner CRC32 (and, when
// available, the inner filename) to identify zipped ROMs without
// decompressing 800+ MB of disc images at scan time.
//
// What we read
// ------------
// Every ZIP archive ends with an "End of Central Directory" record (EOCD,
// signature 0x06054b50) that points at a "Central Directory" (CD) listing
// every entry along with metadata: filename, sizes, and the CRC-32 of the
// uncompressed file. We only need that metadata, so we never touch the
// compressed file bodies — the parser is fast even on multi-hundred-MB
// archives.
//
// Out of scope
// ------------
// - Decompression. Callers that need the inner bytes have to use a real
//   ZIP library; this reader exists only for cheap CRC32 + filename lookup.
// - Zip64. None of Nero's supported ROM archives need 4 GiB+ entries; we
//   reject Zip64 archives explicitly with a clear error so callers can fall
//   back to filename / folder-hint heuristics.
// - Multi-disk archives. Same rationale.
// - Encrypted entries. We can still read their metadata (CRC32 in the CD
//   is the value of the unencrypted/uncompressed file), so we surface them
//   normally. Decryption is out of scope.

import { open, type FileHandle } from "node:fs/promises";

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CD_HEADER = 0x02014b50;

const EOCD_MIN_SIZE = 22;
const EOCD_MAX_SIZE = EOCD_MIN_SIZE + 0xffff; // record + max comment length
const CD_HEADER_FIXED_SIZE = 46;

export interface ZipEntry {
  /** UTF-8 filename within the archive (forward-slash separated). */
  readonly name: string;
  /** Lowercased extension without dot, or `""` if none. */
  readonly extension: string;
  /** Uncompressed size in bytes. */
  readonly uncompressedSize: number;
  /** Lowercase 8-character hex CRC-32 of the uncompressed inner file. */
  readonly crc32: string;
  /**
   * `true` when the entry is a directory entry (trailing `/`). Directory
   * entries always carry CRC32 = 0 and zero-length data; callers should
   * skip them.
   */
  readonly isDirectory: boolean;
}

export type ZipReadErrorKind =
  | "not-zip"
  | "truncated"
  | "unsupported-zip64"
  | "io";

export class ZipReadError extends Error {
  readonly kind: ZipReadErrorKind;
  constructor(kind: ZipReadErrorKind, message: string) {
    super(message);
    this.name = "ZipReadError";
    this.kind = kind;
  }
}

/**
 * Read every entry's metadata (filename, uncompressed size, CRC-32) from
 * the central directory of `path`.
 *
 * The returned array preserves the order of entries in the central
 * directory — usually the order they were added to the archive. Directory
 * entries are included; callers that only care about ROM payloads should
 * filter them out by checking `isDirectory`.
 */
export async function readZipEntries(path: string): Promise<ZipEntry[]> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (e) {
    throw new ZipReadError("io", `failed to open zip: ${(e as Error).message}`);
  }

  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize < EOCD_MIN_SIZE) {
      throw new ZipReadError(
        "not-zip",
        `file is shorter than minimum ZIP size (${fileSize} bytes)`,
      );
    }

    const eocd = await locateEocd(handle, fileSize);
    if (eocd.zip64) {
      throw new ZipReadError(
        "unsupported-zip64",
        "Zip64 archives are not supported by Nero's metadata reader",
      );
    }

    const cdBuf = Buffer.alloc(eocd.cdSize);
    await handle.read(cdBuf, 0, eocd.cdSize, eocd.cdOffset);
    return parseCentralDirectory(cdBuf, eocd.totalEntries);
  } finally {
    await handle.close();
  }
}

interface EocdRecord {
  readonly cdOffset: number;
  readonly cdSize: number;
  readonly totalEntries: number;
  readonly zip64: boolean;
}

async function locateEocd(
  handle: FileHandle,
  fileSize: number,
): Promise<EocdRecord> {
  const tailSize = Math.min(fileSize, EOCD_MAX_SIZE);
  const tailStart = fileSize - tailSize;
  const tail = Buffer.alloc(tailSize);
  await handle.read(tail, 0, tailSize, tailStart);

  // Scan backwards for the EOCD signature; the comment field can contain
  // arbitrary bytes so a forward scan may misfire.
  for (let i = tail.length - EOCD_MIN_SIZE; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== SIG_EOCD) continue;
    const commentLength = tail.readUInt16LE(i + 20);
    if (i + EOCD_MIN_SIZE + commentLength !== tail.length) continue;

    const totalEntriesThisDisk = tail.readUInt16LE(i + 8);
    const totalEntries = tail.readUInt16LE(i + 10);
    const cdSize = tail.readUInt32LE(i + 12);
    const cdOffset = tail.readUInt32LE(i + 16);

    if (totalEntriesThisDisk !== totalEntries) {
      throw new ZipReadError(
        "unsupported-zip64",
        "multi-disk archives are not supported",
      );
    }

    // 0xffffffff in the CD offset/size or 0xffff in the entry count is the
    // sentinel value telling readers to consult the Zip64 EOCD locator.
    const zip64 =
      cdOffset === 0xffffffff ||
      cdSize === 0xffffffff ||
      totalEntries === 0xffff ||
      hasZip64Locator(tail, i);

    return { cdOffset, cdSize, totalEntries, zip64 };
  }

  throw new ZipReadError(
    "not-zip",
    "no End of Central Directory record found (file is not a ZIP archive)",
  );
}

function hasZip64Locator(tail: Buffer, eocdOffset: number): boolean {
  const locatorOffset = eocdOffset - 20;
  if (locatorOffset < 0) return false;
  return tail.readUInt32LE(locatorOffset) === SIG_EOCD64_LOCATOR;
}

function parseCentralDirectory(buf: Buffer, expected: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let off = 0;

  while (off < buf.length) {
    if (off + CD_HEADER_FIXED_SIZE > buf.length) {
      throw new ZipReadError(
        "truncated",
        `central directory truncated at offset ${off}`,
      );
    }

    const sig = buf.readUInt32LE(off);
    if (sig !== SIG_CD_HEADER) {
      throw new ZipReadError(
        "truncated",
        `expected central directory header signature at offset ${off}, found 0x${sig.toString(16)}`,
      );
    }

    const crc32Num = buf.readUInt32LE(off + 16) >>> 0;
    const uncompressedSize = buf.readUInt32LE(off + 24);
    const nameLength = buf.readUInt16LE(off + 28);
    const extraLength = buf.readUInt16LE(off + 30);
    const commentLength = buf.readUInt16LE(off + 32);

    const nameStart = off + CD_HEADER_FIXED_SIZE;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buf.length) {
      throw new ZipReadError(
        "truncated",
        `entry filename runs past end of central directory`,
      );
    }
    const name = buf.toString("utf8", nameStart, nameEnd);

    entries.push({
      name,
      extension: extensionOf(name),
      uncompressedSize,
      crc32: crc32Num.toString(16).padStart(8, "0"),
      isDirectory: name.endsWith("/"),
    });

    off = nameEnd + extraLength + commentLength;
  }

  if (entries.length !== expected) {
    // Some writers report 0xffff for the entry count when there are 65535
    // entries; we already rejected that case above. Mismatches here mean
    // the archive is malformed.
    throw new ZipReadError(
      "truncated",
      `expected ${expected} entries, parsed ${entries.length}`,
    );
  }

  return entries;
}

function extensionOf(name: string): string {
  const slash = name.lastIndexOf("/");
  const tail = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = tail.lastIndexOf(".");
  if (dot <= 0 || dot === tail.length - 1) return "";
  return tail.slice(dot + 1).toLowerCase();
}
