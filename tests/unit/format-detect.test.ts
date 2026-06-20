import { describe, test, expect } from "bun:test";
import {
  detectDatFormat,
  UnknownDatFormatError,
} from "../../src/db/format-detect.ts";

describe("detectDatFormat — extension precedence", () => {
  test(".rdb path → 'rdb'", () => {
    expect(detectDatFormat({ path: "/tmp/Foo.rdb" })).toBe("rdb");
  });

  test(".dat path → 'logiqx-xml'", () => {
    expect(detectDatFormat({ path: "/tmp/Foo.dat" })).toBe("logiqx-xml");
  });

  test(".xml path → 'logiqx-xml'", () => {
    expect(detectDatFormat({ path: "/tmp/Foo.xml" })).toBe("logiqx-xml");
  });

  test(".rdb URL → 'rdb'", () => {
    expect(
      detectDatFormat({ url: "https://example.test/games/Bar.rdb" }),
    ).toBe("rdb");
  });

  test(".DAT URL with case variation → 'logiqx-xml'", () => {
    expect(
      detectDatFormat({ url: "https://example.test/foo.DAT" }),
    ).toBe("logiqx-xml");
  });

  test("path takes precedence over URL", () => {
    expect(
      detectDatFormat({
        path: "/tmp/Foo.rdb",
        url: "https://example.test/Foo.dat",
      }),
    ).toBe("rdb");
  });

  test("URL with query string and .rdb pathname still resolves", () => {
    expect(
      detectDatFormat({
        url: "https://example.test/Foo.rdb?ref=master",
      }),
    ).toBe("rdb");
  });
});

describe("detectDatFormat — magic-byte fallback", () => {
  const RARCHDB = new Uint8Array([0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00]);

  test("RARCHDB prefix → 'rdb'", () => {
    expect(detectDatFormat({ head: RARCHDB })).toBe("rdb");
  });

  test("XML prologue → 'logiqx-xml'", () => {
    const head = new TextEncoder().encode(`<?xml version="1.0"?><datafile>`);
    expect(detectDatFormat({ head })).toBe("logiqx-xml");
  });

  test("leading whitespace before XML prologue still detected", () => {
    const head = new TextEncoder().encode(`   \n\t<?xml version="1.0"?>`);
    expect(detectDatFormat({ head })).toBe("logiqx-xml");
  });

  test("<datafile> root without XML prologue still detected", () => {
    const head = new TextEncoder().encode(`<datafile>\n  <header>`);
    expect(detectDatFormat({ head })).toBe("logiqx-xml");
  });
});

describe("detectDatFormat — ambiguous input", () => {
  test("no input throws UnknownDatFormatError", () => {
    expect(() => detectDatFormat({})).toThrow(UnknownDatFormatError);
  });

  test("non-matching head and no extension throws", () => {
    expect(() =>
      detectDatFormat({ head: new Uint8Array([0xff, 0xfe, 0xfd]) }),
    ).toThrow(UnknownDatFormatError);
  });

  test("path with unknown extension and no head throws", () => {
    expect(() => detectDatFormat({ path: "/tmp/Foo.bin" })).toThrow(
      UnknownDatFormatError,
    );
  });
});

describe("detectDatFormat — extension wins over magic when both present", () => {
  test(".rdb extension overrides XML-looking head bytes", () => {
    const head = new TextEncoder().encode(`<?xml ?>`);
    expect(detectDatFormat({ path: "/tmp/Foo.rdb", head })).toBe("rdb");
  });

  test(".dat extension overrides RARCHDB-looking head bytes", () => {
    const RARCHDB = new Uint8Array([
      0x52, 0x41, 0x52, 0x43, 0x48, 0x44, 0x42, 0x00,
    ]);
    expect(detectDatFormat({ path: "/tmp/Foo.dat", head: RARCHDB })).toBe(
      "logiqx-xml",
    );
  });
});
