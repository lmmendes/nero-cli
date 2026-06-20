export interface Hashes {
  readonly sha1: string;
  readonly md5: string;
  readonly crc32: string;
}

/**
 * Subset of {@link Hashes} that callers can produce without reading the
 * full file. Zip-aware classification, for instance, gets the inner ROM's
 * CRC-32 from the central directory but cannot compute SHA-1 / MD-5
 * without decompressing — those fields stay `undefined` in that case.
 */
export interface PartialHashes {
  readonly sha1?: string;
  readonly md5?: string;
  readonly crc32: string;
}

export async function computeHashes(filePath: string): Promise<Hashes> {
  const buffer = await Bun.file(filePath).arrayBuffer();
  return computeHashesOfBytes(new Uint8Array(buffer));
}

export function computeHashesOfBytes(bytes: Uint8Array): Hashes {
  const sha1Hasher = new Bun.CryptoHasher("sha1");
  sha1Hasher.update(bytes);
  const md5Hasher = new Bun.CryptoHasher("md5");
  md5Hasher.update(bytes);

  const sha1 = (sha1Hasher.digest("hex") as string).toLowerCase();
  const md5 = (md5Hasher.digest("hex") as string).toLowerCase();
  const crc32Num = Bun.hash.crc32(bytes) >>> 0;
  const crc32 = crc32Num.toString(16).padStart(8, "0");

  return { sha1, md5, crc32 };
}
