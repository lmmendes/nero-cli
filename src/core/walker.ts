import { join, basename, extname } from "node:path";
import { stat } from "node:fs/promises";
import { Glob } from "bun";
import { relativeToRoot } from "../util/paths.ts";

export interface RomFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly extension: string;
  readonly size: number;
}

export interface WalkOptions {
  readonly root: string;
}

export async function* walk(opts: WalkOptions): AsyncIterable<RomFile> {
  const { root } = opts;
  const glob = new Glob("**/*");

  for await (const rel of glob.scan({
    cwd: root,
    onlyFiles: true,
    dot: false,
    followSymlinks: false,
    absolute: false,
  })) {
    const absolute = join(root, rel);

    let info;
    try {
      info = await stat(absolute);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;

    const fileName = basename(rel);
    const extWithDot = extname(rel);
    const extension = extWithDot ? extWithDot.slice(1).toLowerCase() : "";

    yield {
      absolutePath: absolute,
      relativePath: relativeToRoot(root, absolute),
      fileName,
      extension,
      size: info.size,
    };
  }
}
