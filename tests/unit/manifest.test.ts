import { describe, test, expect } from "bun:test";
import {
  MANIFEST,
  MANIFEST_SKIP_LIST,
  type ManifestEntry,
} from "../../src/db/manifest.ts";
import { MACHINES, byCanonical } from "../../src/core/machines.ts";

describe("source manifest invariants", () => {
  test("every entry's URL parses and uses https:// (FR-024)", () => {
    for (const entry of MANIFEST) {
      let url: URL;
      try {
        url = new URL(entry.url);
      } catch (e) {
        throw new Error(
          `manifest entry for '${entry.machine}' has unparseable url '${entry.url}': ${(e as Error).message}`,
        );
      }
      expect(url.protocol).toBe("https:");
    }
  });

  test("every entry's machine matches a canonical Machine in src/core/machines.ts", () => {
    for (const entry of MANIFEST) {
      const m = byCanonical(entry.machine);
      expect(m).toBeDefined();
      expect(m?.canonical).toBe(entry.machine);
    }
  });

  test("every taxonomy machine is in MANIFEST or MANIFEST_SKIP_LIST (never both)", () => {
    const manifestMachines = new Set(MANIFEST.map((e) => e.machine));
    const skipMachines = new Set(MANIFEST_SKIP_LIST.map((s) => s.machine));
    const taxonomyMachines = new Set(MACHINES.map((m) => m.canonical));

    // every taxonomy machine is in exactly one of MANIFEST or MANIFEST_SKIP_LIST
    for (const canonical of taxonomyMachines) {
      const inManifest = manifestMachines.has(canonical);
      const inSkip = skipMachines.has(canonical);
      if (!inManifest && !inSkip) {
        throw new Error(
          `taxonomy machine '${canonical}' is missing from both MANIFEST and MANIFEST_SKIP_LIST`,
        );
      }
      if (inManifest && inSkip) {
        throw new Error(
          `taxonomy machine '${canonical}' is in BOTH MANIFEST and MANIFEST_SKIP_LIST`,
        );
      }
    }
    // every manifest entry maps to a taxonomy machine
    for (const m of manifestMachines) {
      expect(taxonomyMachines.has(m)).toBe(true);
    }
    // every skip-list entry maps to a taxonomy machine
    for (const m of skipMachines) {
      expect(taxonomyMachines.has(m)).toBe(true);
    }
    // exactly one entry per machine in MANIFEST and in skip-list
    expect(manifestMachines.size).toBe(MANIFEST.length);
    expect(skipMachines.size).toBe(MANIFEST_SKIP_LIST.length);
    // partition adds up: |manifest| + |skip| === |taxonomy|
    expect(MANIFEST.length + MANIFEST_SKIP_LIST.length).toBe(MACHINES.length);
  });

  test("every skip-list entry has a non-empty reason", () => {
    for (const skipped of MANIFEST_SKIP_LIST) {
      expect(typeof skipped.reason).toBe("string");
      expect(skipped.reason.trim().length).toBeGreaterThan(0);
    }
  });

  test("every v1-machine entry uses the libretro RDB format (Phase 7 pivot)", () => {
    for (const entry of MANIFEST) {
      expect(entry.format).toBe("rdb");
    }
  });

  test("every v1-machine URL points at the libretro /master/rdb/ folder", () => {
    const expectedPrefix =
      "https://raw.githubusercontent.com/libretro/libretro-database/master/rdb/";
    for (const entry of MANIFEST) {
      expect(entry.url.startsWith(expectedPrefix)).toBe(true);
      expect(entry.url.endsWith(".rdb")).toBe(true);
    }
  });

  test("every entry has a non-empty label", () => {
    for (const entry of MANIFEST) {
      expect(typeof entry.label).toBe("string");
      expect(entry.label.length).toBeGreaterThan(0);
    }
  });

  test("arcade umbrella: every cps* sub-machine is on the skip-list and points to the arcade entry", () => {
    // v1.3 invariant: cps1/cps2/cps3 don't have their own per-board dat,
    // they're served by the umbrella `arcade` entry. Make sure the
    // skip-list reasons are consistent and that arcade itself IS in
    // MANIFEST so users can sync it.
    const skipByMachine = new Map(
      MANIFEST_SKIP_LIST.map((s) => [s.machine, s.reason]),
    );
    for (const sub of ["cps1", "cps2", "cps3"]) {
      const reason = skipByMachine.get(sub);
      expect(reason, `cps* sub-machine '${sub}' missing from skip-list`).toBeDefined();
      expect(reason).toContain("arcade");
    }
    const arcadeEntry = MANIFEST.find((e) => e.machine === "arcade");
    expect(arcadeEntry, "arcade umbrella missing from MANIFEST").toBeDefined();
    expect(arcadeEntry?.url).toContain("MAME.rdb");
  });

  test("ManifestEntry type is structurally complete (compile-time check)", () => {
    // This test exists to catch accidental field removals at the type level.
    // If ManifestEntry is missing a field, this assignment fails to compile.
    const sample: ManifestEntry = {
      machine: "nes",
      label: "NES (test)",
      url: "https://example.test/nes.rdb",
      format: "rdb",
    };
    expect(sample.machine).toBe("nes");
    // The XML format is still part of the union (used by db update --from <legacy.dat>).
    const xmlSample: ManifestEntry = {
      machine: "snes",
      label: "SNES (test)",
      url: "https://example.test/snes.dat",
      format: "logiqx-xml",
    };
    expect(xmlSample.format).toBe("logiqx-xml");
  });
});
