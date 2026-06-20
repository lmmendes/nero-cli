import type { Database } from "bun:sqlite";
import { XMLParser } from "fast-xml-parser";
import { readFile } from "node:fs/promises";
import { byCanonical, byFolderHint } from "../core/machines.ts";
import { type Result, ok, err } from "../util/result.ts";
import {
  type DatFormat,
  detectDatFormat,
  UnknownDatFormatError,
} from "./format-detect.ts";
import { parseRdb, RdbParseError, type RdbRecord } from "./rdb-parser.ts";

export type ImportSource =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "url"; readonly url: string };

export type ImportError =
  | { readonly kind: "fetch-failed"; readonly message: string }
  | { readonly kind: "read-failed"; readonly message: string }
  | { readonly kind: "parse-failed"; readonly message: string }
  | { readonly kind: "unknown-format"; readonly message: string }
  | { readonly kind: "unknown-machine"; readonly hint: string };

export interface ImportResult {
  readonly added: number;
  readonly total: number;
  readonly sourceId: string;
  readonly format: DatFormat;
}

export interface ImportOptions {
  /** Canonical machine override (skips header-based inference). */
  readonly machine?: string;
  /**
   * Explicit DAT format. If omitted, the importer auto-detects
   * via extension first then magic-byte sniffing.
   */
  readonly format?: DatFormat;
}

/** Internal record shape consumed by the SQLite write loop. */
interface DatRecord {
  readonly title: string;
  readonly region: string | null;
  readonly sha1?: string;
  readonly md5?: string;
  readonly crc32?: string;
}

export async function importDat(
  db: Database,
  source: ImportSource,
  options: ImportOptions = {},
): Promise<Result<ImportResult, ImportError>> {
  let bytes: Uint8Array;
  if (source.kind === "file") {
    try {
      bytes = await readFile(source.path);
    } catch (e) {
      return err({ kind: "read-failed", message: (e as Error).message });
    }
  } else {
    try {
      const res = await fetch(source.url);
      if (!res.ok) {
        return err({
          kind: "fetch-failed",
          message: `HTTP ${res.status} ${res.statusText}`,
        });
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      return err({ kind: "fetch-failed", message: (e as Error).message });
    }
  }

  let format: DatFormat;
  if (options.format) {
    format = options.format;
  } else {
    try {
      format = detectDatFormat({
        ...(source.kind === "file" ? { path: source.path } : { url: source.url }),
        head: bytes.subarray(0, Math.min(bytes.length, 64)),
      });
    } catch (e) {
      if (e instanceof UnknownDatFormatError) {
        return err({ kind: "unknown-format", message: e.message });
      }
      throw e;
    }
  }

  let parsedHeaderName: string;
  let recordsIter: Iterable<DatRecord>;
  try {
    if (format === "logiqx-xml") {
      const xml = new TextDecoder("utf-8").decode(bytes);
      const xmlOutcome = parseLogiqxXml(xml);
      if (!xmlOutcome.ok) return xmlOutcome;
      parsedHeaderName = xmlOutcome.value.headerName;
      recordsIter = xmlOutcome.value.records;
    } else {
      parsedHeaderName = "";
      recordsIter = collectRdbRecords(bytes);
    }
  } catch (e) {
    return err({ kind: "parse-failed", message: (e as Error).message });
  }

  const machineHint = options.machine ?? parsedHeaderName ??
    fileBaseHint(source);
  const machine =
    (options.machine ? byCanonical(options.machine) : undefined) ??
    byCanonical(machineHint) ??
    byFolderHint(machineHint);

  if (!machine) {
    return err({
      kind: "unknown-machine",
      hint: machineHint || "(no header name)",
    });
  }

  const sourceId = sanitizeSourceId(
    parsedHeaderName || `dat-${machine.canonical}`,
  );

  let added = 0;
  const insert = db.query(
    `INSERT OR REPLACE INTO rom_hash
       (sha1, md5, crc32, machine, title, region, source)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertSource = db.query(
    `INSERT OR REPLACE INTO dat_source
       (id, last_imported, entry_count, sha256, format)
     VALUES (?, ?, ?, ?, ?)`,
  );

  db.exec("BEGIN TRANSACTION");
  try {
    for (const rec of recordsIter) {
      if (!rec.sha1) continue;
      insert.run(
        rec.sha1.toLowerCase(),
        rec.md5 ? rec.md5.toLowerCase() : null,
        rec.crc32 ? rec.crc32.toLowerCase().padStart(8, "0") : null,
        machine.canonical,
        rec.title,
        rec.region,
        sourceId,
      );
      added++;
    }

    const sha256 = await sha256OfBytes(bytes);
    upsertSource.run(
      sourceId,
      new Date().toISOString(),
      added,
      sha256,
      format,
    );

    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    return err({ kind: "parse-failed", message: (e as Error).message });
  }

  const totalRow = db
    .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rom_hash")
    .get();
  const total = totalRow?.c ?? 0;
  return ok({ added, total, sourceId, format });
}

// -- Logiqx XML path ------------------------------------------------------

interface DatRom {
  readonly name?: string;
  readonly sha1?: string;
  readonly md5?: string;
  readonly crc?: string;
}

interface DatGame {
  readonly name?: string;
  readonly description?: string;
  readonly rom: DatRom | DatRom[];
}

interface DatHeader {
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
}

interface DatFile {
  readonly datafile: {
    readonly header?: DatHeader;
    readonly game: DatGame | DatGame[];
  };
}

const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseAttributeValue: false,
  textNodeName: "#text",
  isArray: (name) => name === "game" || name === "rom",
  trimValues: true,
});

interface LogiqxParseValue {
  readonly headerName: string;
  readonly records: Iterable<DatRecord>;
}

function parseLogiqxXml(
  xml: string,
): Result<LogiqxParseValue, ImportError> {
  let parsed: DatFile;
  try {
    parsed = XML_PARSER.parse(xml) as DatFile;
  } catch (e) {
    return err({ kind: "parse-failed", message: (e as Error).message });
  }
  if (!parsed?.datafile) {
    return err({
      kind: "parse-failed",
      message: "missing <datafile> root element",
    });
  }
  const games = parsed.datafile.game;
  if (!games) {
    return err({ kind: "parse-failed", message: "no <game> entries" });
  }
  const headerName = parsed.datafile.header?.name?.trim() ?? "";
  const gameList: DatGame[] = Array.isArray(games) ? games : [games];
  const records = function* (): Generator<DatRecord, void, undefined> {
    for (const game of gameList) {
      const nameAttr = (game as unknown as Record<string, unknown>)["@_name"];
      const title = (
        (typeof nameAttr === "string" ? nameAttr : undefined) ??
        game.description ??
        ""
      ).trim();
      if (!title) continue;
      const region = extractRegion(title);
      const roms: DatRom[] = Array.isArray(game.rom)
        ? game.rom
        : game.rom
          ? [game.rom]
          : [];
      for (const rom of roms) {
        const sha1 = readXmlAttr(rom, "sha1");
        const md5 = readXmlAttr(rom, "md5");
        const crc = readXmlAttr(rom, "crc");
        yield {
          title,
          region,
          ...(sha1 ? { sha1 } : {}),
          ...(md5 ? { md5 } : {}),
          ...(crc ? { crc32: crc } : {}),
        };
      }
    }
  };
  return ok({ headerName, records: records() });
}

function readXmlAttr(rom: DatRom, key: "sha1" | "md5" | "crc"): string | undefined {
  const value =
    (rom as Record<string, unknown>)[`@_${key}`] ??
    (rom as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

// -- RDB binary path ------------------------------------------------------

function* collectRdbRecords(
  bytes: Uint8Array,
): Generator<DatRecord, void, undefined> {
  let iter: Generator<RdbRecord, void, undefined>;
  try {
    iter = parseRdb(bytes);
  } catch (e) {
    if (e instanceof RdbParseError) {
      throw new Error(e.message);
    }
    throw e;
  }
  for (const r of iter) {
    yield {
      title: r.title,
      region: extractRegion(r.title),
      ...(r.sha1 ? { sha1: r.sha1 } : {}),
      ...(r.md5 ? { md5: r.md5 } : {}),
      ...(r.crc32 ? { crc32: r.crc32 } : {}),
    };
  }
}

// -- Shared helpers -------------------------------------------------------

function fileBaseHint(source: ImportSource): string {
  const ref = source.kind === "file" ? source.path : source.url;
  const last = ref.split(/[\\/]/).pop() ?? "";
  return last.replace(/\.(dat|xml|rdb)$/i, "");
}

function extractRegion(title: string): string | null {
  const match = title.match(/\(([^()]+)\)/);
  return match ? match[1]!.trim() : null;
}

function sanitizeSourceId(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "dat"
  );
}

async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return (hasher.digest("hex") as string).toLowerCase();
}

export function describeImportError(e: ImportError): string {
  switch (e.kind) {
    case "fetch-failed":
      return `failed to download DAT: ${e.message}`;
    case "read-failed":
      return `failed to read DAT file: ${e.message}`;
    case "parse-failed":
      return `failed to parse DAT: ${e.message}`;
    case "unknown-format":
      return e.message;
    case "unknown-machine":
      return `could not determine machine for DAT (got hint: "${e.hint}"). Use --machine <canonical> to specify (e.g., nes, snes, gb).`;
  }
}
