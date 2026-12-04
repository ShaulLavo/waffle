import * as fs from "node:fs/promises";
// Node runs this module directly in tests, so the import names its file.
import { rawNameError } from "./git-filesystem.ts";
import type { GitCaller, GitFilesystem } from "./git-types";

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Node and Bun decode directory entries lossily, so a raw byte would reach Git as U+FFFD and
 * stage the file under another name, or stage a real U+FFFD file in its place. On POSIX, where
 * names are bytes, read them as bytes and refuse one that is not valid UTF-8, as the Waffle
 * filesystem adapter does. Windows names are UTF-16, which libuv returns as WTF-8; an unpaired
 * surrogate is not a raw byte, so Windows keeps the plain listing.
 */
const readdir = process.platform === "win32" ? fs.readdir : readdirBytes;

async function readdirBytes(path: string) {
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

/** The process's user and groups, where the platform has them. */
const caller: GitCaller | undefined = process.getuid
  ? { uid: process.getuid(), gid: process.getgid!(), groups: process.getgroups?.() ?? [] }
  : undefined;

/** Node-compatible promise FS. Under a Waffle interpreter (Bun) this is the shared Waffle filesystem. */
export const nodeGitFilesystem: GitFilesystem = {
  caller,
  promises: {
    async readFile(path, encoding) {
      const bytes = await fs.readFile(path);
      const format = typeof encoding === "string" ? encoding : encoding?.encoding;
      return format ? bytes.toString("utf8") : bytes;
    },
    writeFile: (path, data, options) => fs.writeFile(path, data, options),
    rename: fs.rename,
    unlink: fs.unlink,
    readdir: (path) => readdir(path),
    async mkdir(path) {
      await fs.mkdir(path);
    },
    rmdir: fs.rmdir,
    stat: fs.stat,
    lstat: fs.lstat,
    readlink: fs.readlink,
    symlink: (target, path) =>
      fs.symlink(typeof target === "string" ? target : Buffer.from(target), path),
    realpath: (path) => fs.realpath(path),
  },
};
