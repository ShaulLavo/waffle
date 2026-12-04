import * as fs from "node:fs/promises";
// Node runs this module directly in tests, so the import names its file.
import { rawNameError } from "./git-filesystem.ts";
import type { GitCaller, GitFilesystem, GitStat } from "./git-types";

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

const BILLION = 1_000_000_000n;

/**
 * Stats with exact times. Upstream derives nanoseconds from `mtimeMs` and `ctimeMs`, doubles
 * that lose them, so the times native Git records in the index would never match and every
 * file it refreshed would read as changed. Seconds and nanoseconds given whole are used as they
 * are.
 */
async function exactStat(
  read: (path: string, options: { bigint: true }) => Promise<import("node:fs").BigIntStats>,
  path: string,
): Promise<GitStat> {
  const stats = await read(path, { bigint: true });
  return {
    mode: Number(stats.mode),
    size: Number(stats.size),
    ino: Number(stats.ino),
    mtimeMs: Number(stats.mtimeMs),
    ctimeMs: Number(stats.ctimeMs),
    mtimeSeconds: Number(stats.mtimeNs / BILLION),
    mtimeNanoseconds: Number(stats.mtimeNs % BILLION),
    ctimeSeconds: Number(stats.ctimeNs / BILLION),
    ctimeNanoseconds: Number(stats.ctimeNs % BILLION),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    dev: Number(stats.dev),
    isFile: () => stats.isFile(),
    isDirectory: () => stats.isDirectory(),
    isSymbolicLink: () => stats.isSymbolicLink(),
  };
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
    stat: (path) => exactStat(fs.stat, path),
    lstat: (path) => exactStat(fs.lstat, path),
    readlink: fs.readlink,
    symlink: (target, path) =>
      fs.symlink(typeof target === "string" ? target : Buffer.from(target), path),
    realpath: (path) => fs.realpath(path),
  },
};
