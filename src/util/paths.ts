import { resolve, relative, sep, isAbsolute } from "node:path";
import { stat, access, constants } from "node:fs/promises";
import { type Result, ok, err } from "./result.ts";

export type LibraryRootError =
  | { kind: "not-found"; path: string }
  | { kind: "not-a-directory"; path: string }
  | { kind: "not-readable"; path: string };

export async function validateLibraryRoot(
  path: string,
): Promise<Result<string, LibraryRootError>> {
  const absolute = isAbsolute(path) ? path : resolve(process.cwd(), path);

  let info;
  try {
    info = await stat(absolute);
  } catch {
    return err({ kind: "not-found", path: absolute });
  }

  if (!info.isDirectory()) {
    return err({ kind: "not-a-directory", path: absolute });
  }

  try {
    await access(absolute, constants.R_OK);
  } catch {
    return err({ kind: "not-readable", path: absolute });
  }

  return ok(absolute);
}

export function isInsideRoot(root: string, candidate: string): boolean {
  const absRoot = resolve(root);
  const absCandidate = resolve(candidate);
  if (absCandidate === absRoot) return true;
  const rel = relative(absRoot, absCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function relativeToRoot(root: string, absolute: string): string {
  const rel = relative(resolve(root), resolve(absolute));
  return rel.split(sep).join("/");
}

export function describeLibraryRootError(e: LibraryRootError): string {
  switch (e.kind) {
    case "not-found":
      return `library root does not exist: ${e.path}`;
    case "not-a-directory":
      return `library root is not a directory: ${e.path}`;
    case "not-readable":
      return `library root is not readable: ${e.path}`;
  }
}
