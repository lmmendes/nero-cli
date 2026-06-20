import { describe, test, expect } from "bun:test";
import { detect } from "../../src/core/mixed.ts";
import { byCanonical } from "../../src/core/machines.ts";
import type { Classification } from "../../src/core/classifier.ts";

function classification(
  relativePath: string,
  canonical: string | null,
): Classification {
  const machine = canonical ? byCanonical(canonical) ?? null : null;
  const fileName = relativePath.split("/").pop() ?? relativePath;
  const dot = fileName.lastIndexOf(".");
  return {
    file: {
      absolutePath: `/abs/${relativePath}`,
      relativePath,
      fileName,
      extension: dot > 0 ? fileName.slice(dot + 1).toLowerCase() : "",
      size: 0,
    },
    machine,
    title: dot > 0 ? fileName.slice(0, dot) : fileName,
    source: machine ? "filename" : "unidentified",
    hashes: null,
  };
}

describe("mixed-placement detector", () => {
  test("matching folder + machine produces no record", () => {
    const out = detect([classification("NES/Foo.nes", "nes")], "/root");
    expect(out).toEqual([]);
  });

  test("mismatched folder vs detected machine produces one record", () => {
    const out = detect(
      [classification("NES/Misplaced.smc", "snes")],
      "/root",
    );
    expect(out.length).toBe(1);
    expect(out[0]?.relativePath).toBe("NES/Misplaced.smc");
    expect(out[0]?.detectedMachine.canonical).toBe("snes");
    expect(out[0]?.folderImpliedMachine.canonical).toBe("nes");
  });

  test("nested console-named folders use the NEAREST ancestor (edge case)", () => {
    const out = detect(
      [classification("NES/SNES/game.nes", "nes")],
      "/root",
    );
    expect(out.length).toBe(1);
    expect(out[0]?.folderImpliedMachine.canonical).toBe("snes");
    expect(out[0]?.detectedMachine.canonical).toBe("nes");
  });

  test("Unidentified files never produce a record (US2 acceptance #3)", () => {
    const out = detect(
      [classification("NES/Mystery.xyz", null)],
      "/root",
    );
    expect(out).toEqual([]);
  });

  test("folder-name normalisation: 'Mega Drive', 'mega-drive', 'megadrive' all match Genesis", () => {
    expect(detect([classification("Mega Drive/Game.nes", "nes")], "/root").length).toBe(1);
    expect(detect([classification("mega-drive/Game.nes", "nes")], "/root").length).toBe(1);
    expect(detect([classification("megadrive/Game.nes", "nes")], "/root").length).toBe(1);
  });

  test("unknown folder names are ignored (no false positives)", () => {
    const out = detect(
      [classification("Random/Subfolder/Game.smc", "snes")],
      "/root",
    );
    expect(out).toEqual([]);
  });

  test("file at the library root produces no record (no console-named ancestor)", () => {
    const out = detect([classification("Foo.nes", "nes")], "/root");
    expect(out).toEqual([]);
  });
});
