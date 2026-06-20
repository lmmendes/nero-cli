import { dirname, basename } from "node:path";
import { byFolderHint, type Machine } from "./machines.ts";
import type { Classification } from "./classifier.ts";
import type { MixedPlacement } from "./catalog.ts";

export function detect(
  classifications: readonly Classification[],
  libraryRoot: string,
): MixedPlacement[] {
  const out: MixedPlacement[] = [];

  for (const c of classifications) {
    if (!c.machine) continue;
    const detectedMachine = c.machine;

    const folderImplied = nearestAncestorMachine(c.file.relativePath);
    if (!folderImplied) continue;

    if (folderImplied.canonical === detectedMachine.canonical) continue;

    out.push({
      relativePath: c.file.relativePath,
      detectedMachine,
      folderImpliedMachine: folderImplied,
    });
  }

  void libraryRoot;
  return out;
}

function nearestAncestorMachine(relativePath: string): Machine | null {
  const ancestors: string[] = [];
  let current = dirname(relativePath);

  while (current && current !== "." && current !== "/") {
    ancestors.push(basename(current));
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }

  for (const name of ancestors) {
    const machine = byFolderHint(name);
    if (machine) return machine;
  }
  return null;
}
