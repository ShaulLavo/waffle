import * as fs from "node:fs/promises";
// Node runs this module directly in tests, so the import names its file.
import { rawNameError } from "./git-filesystem.ts";
import type { GitFilesystem } from "./git-types";

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Node and Bun decode directory entries lossily, so a raw byte would reach Git as U+FFFD and
 * stage the file under another name, or stage a real U+FFFD file in its place. Read the names
 * as bytes and refuse one that is not valid UTF-8, as the Waffle filesystem adapter does.
 */
async function readdir(path: string) {
  const base = path.endsWith("/") ? path : `${path}/`;
  return Array.from(await fs.readdir(path, { encoding: "buffer" }), (name) => {
    try {
      return strict.decode(name);
    } catch {
      throw rawNameError(`${base}${showRaw(name)}`);
    }
  });
}

/** Spell each byte that is not part of a valid UTF-8 sequence as `\xNN`. */
function showRaw(bytes: Uint8Array) {
  let shown = "";
  let start = 0;
  while (start < bytes.length) {
    // The count of leading one bits in the lead byte is the sequence length.
    const size = Math.max(1, Math.clz32(~(bytes[start]! << 24)));
    try {
      shown += strict.decode(bytes.subarray(start, start + size));
      start += size;
    } catch {
      shown += `\\x${bytes[start]!.toString(16).padStart(2, "0")}`;
      start += 1;
    }
  }
  return shown;
}

/** Node-compatible promise FS. Under a Waffle interpreter (Bun) this is the shared Waffle filesystem. */
export const nodeGitFilesystem: GitFilesystem = {
  promises: {
    async readFile(path, encoding) {
      const bytes = await fs.readFile(path);
      const format = typeof encoding === "string" ? encoding : encoding?.encoding;
      return format ? bytes.toString("utf8") : bytes;
    },
    writeFile: fs.writeFile,
    unlink: fs.unlink,
    readdir,
    async mkdir(path) {
      await fs.mkdir(path);
    },
    rmdir: fs.rmdir,
    stat: fs.stat,
    lstat: fs.lstat,
    readlink: fs.readlink,
    symlink: fs.symlink,
  },
};
