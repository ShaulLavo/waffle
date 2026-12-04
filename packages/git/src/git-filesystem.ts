import type { Runtime } from "@waffle-os/runtime";
import type { GitFilesystem, GitStat } from "./git-types";

class GitFilesystemError extends Error {
  readonly code: string;
  constructor(code: string, path: string, detail?: string) {
    super(detail ? `${code}: ${path}: ${detail}` : `${code}: ${path}`);
    this.code = code;
  }
}

/** Native Git stores any bytes in a name; isomorphic-git, and so Waffle's Git, only UTF-8. */
export const NOT_UTF8 = "name is not valid UTF-8, and Waffle's Git requires UTF-8 names";

/** Waffle spells each byte that is not valid UTF-8 as one escape, U+DC80..U+DCFF. */
const rawByte = /[\uDC80-\uDCFF]/u;
const rawBytes = /[\uDC80-\uDCFF]/gu;

/**
 * isomorphic-git stores pathnames as UTF-8 text and would turn a raw byte into U+FFFD, staging
 * the file under another name. Refuse such a name before Git sees it, and print each raw byte
 * as `\xNN` so the message names the real file.
 */
function gitPath(path: string): string {
  if (!rawByte.test(path)) return path;
  const shown = path.replace(rawBytes, (escape) => {
    const byte = escape.charCodeAt(0) - 0xdc00;
    return `\\x${byte.toString(16).padStart(2, "0")}`;
  });
  throw rawNameError(shown);
}

/** The refusal for a name that is not valid UTF-8, given as shown with raw bytes as `\xNN`. */
export function rawNameError(shown: string): Error {
  return new GitFilesystemError("EILSEQ", shown, NOT_UTF8);
}

/** WASI's `EEXIST`, which the Waffle filesystem reports for an exclusive create. */
const WASI_EEXIST = 20;

function errno(error: unknown) {
  return error && typeof error === "object" && "errno" in error ? error.errno : undefined;
}

/** Linux's `MAXSYMLINKS`: how many symbolic links one path resolution may follow. */
const MAXSYMLINKS = 40;

/**
 * POSIX `realpath`. The kernel walks the path, resolving every intermediate symbolic link, and
 * reports a final one with its target; that target is resolved against the link's directory in
 * turn, as many times as Linux allows.
 */
async function realpath(filesystem: Runtime["filesystem"], path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops <= MAXSYMLINKS; hops++) {
    const resolved = await filesystem.resolvePath(gitPath(current));
    if (!resolved) throw new GitFilesystemError("ENOENT", path);
    if (resolved.kind !== "symlink") return resolved.path;
    const parent = resolved.path.slice(0, resolved.path.lastIndexOf("/")) || "/";
    const { target } = resolved;
    current = target.startsWith("/") ? target : `${parent === "/" ? "" : parent}/${target}`;
  }
  throw new GitFilesystemError("ELOOP", path);
}

/** Adapt only the caller's public Waffle filesystem capability, never its owner. */
export function gitFilesystem(filesystem: Runtime["filesystem"]): GitFilesystem {
  const entry = async (path: string) => {
    const found = await filesystem.lookup(gitPath(path));
    if (!found) throw new GitFilesystemError("ENOENT", path);
    if (found.kind === "symlink") throw new GitFilesystemError("ENOTSUP", path);
    return found;
  };
  const directory = async (path: string) => {
    const found = await entry(path);
    if (found.kind !== "dir") throw new GitFilesystemError("ENOTDIR", path);
    return found;
  };
  type Found = NonNullable<Awaited<ReturnType<typeof filesystem.lookup>>>;
  /** What `stat` and `lstat` report for an entry one lookup found. */
  const describe = async (path: string, found: Found): Promise<GitStat> => {
    const link = found.kind === "symlink";
    const bytes = found.kind === "file" ? await filesystem.readFile(path) : undefined;
    let mode = 0o040755;
    if (found.kind === "file") mode = 0o100644;
    if (link) mode = 0o120000;
    return {
      mode,
      // A link's size is its target's length, as POSIX `lstat` reports it.
      size: link ? new TextEncoder().encode(found.target).byteLength : (bytes?.byteLength ?? 0),
      ino: found.ino,
      mtimeMs: found.mtime,
      ctimeMs: found.ctime,
      uid: 0,
      gid: 0,
      dev: 0,
      isFile: () => found.kind === "file",
      isDirectory: () => found.kind === "dir",
      isSymbolicLink: () => link,
    };
  };
  const found = async (path: string) => {
    const result = await filesystem.lookup(gitPath(path));
    if (!result) throw new GitFilesystemError("ENOENT", path);
    return result;
  };
  /**
   * The file POSIX `open` reads at `path`: a symbolic link is followed, and a dangling one is
   * ENOENT, so a linked ref file such as `CHERRY_PICK_HEAD` reads as native Git reads it.
   */
  const readable = async (path: string) => {
    const found = await filesystem.lookup(gitPath(path));
    if (!found) throw new GitFilesystemError("ENOENT", path);
    const file = found.kind === "symlink" ? await realpath(filesystem, path) : path;
    const target = file === path ? found : await entry(file);
    if (target.kind !== "file") throw new GitFilesystemError("EISDIR", path);
    return file;
  };
  /** POSIX `lstat`: a symbolic link is described itself. */
  const lstat = async (path: string) => describe(path, await found(path));
  /** POSIX `stat`: a symbolic link is followed, and a dangling one is ENOENT. */
  const stat = async (path: string): Promise<GitStat> => {
    const result = await found(path);
    if (result.kind !== "symlink") return describe(path, result);
    const target = await realpath(filesystem, path);
    return describe(target, await found(target));
  };
  return {
    promises: {
      async readFile(path, encoding) {
        const file = await readable(path);
        const bytes = await filesystem.readFile(file);
        if (!bytes) throw new GitFilesystemError("ENOENT", path);
        const format = typeof encoding === "string" ? encoding : encoding?.encoding;
        return format ? new TextDecoder().decode(bytes) : bytes;
      },
      async writeFile(path, data, options) {
        const existing = await filesystem.lookup(gitPath(path));
        if (existing && options?.flag === "wx") throw new GitFilesystemError("EEXIST", path);
        if (existing && existing.kind !== "file") throw new GitFilesystemError("ENOTSUP", path);
        await directory(path.slice(0, path.lastIndexOf("/")) || "/");
        try {
          await filesystem.writeFile(path, data, { exclusive: options?.flag === "wx" });
        } catch (error) {
          if (errno(error) === WASI_EEXIST) throw new GitFilesystemError("EEXIST", path);
          throw error;
        }
      },
      async rename(from, to) {
        const found = await entry(from);
        if (found.kind !== "file") throw new GitFilesystemError("EISDIR", from);
        await directory(to.slice(0, to.lastIndexOf("/")) || "/");
        await filesystem.move(from, gitPath(to));
      },
      // POSIX `unlink` removes a symbolic link itself, never its target.
      async unlink(path) {
        const found = await filesystem.lookup(gitPath(path));
        if (!found) throw new GitFilesystemError("ENOENT", path);
        if (found.kind !== "file" && found.kind !== "symlink")
          throw new GitFilesystemError("EISDIR", path);
        await filesystem.remove(path);
      },
      async readdir(path) {
        const base = path.endsWith("/") ? path : `${path}/`;
        return Array.from((await directory(path)).children.keys(), (name) => {
          gitPath(`${base}${name}`);
          return name;
        });
      },
      async mkdir(path) {
        if (await filesystem.lookup(gitPath(path))) throw new GitFilesystemError("EEXIST", path);
        await directory(path.slice(0, path.lastIndexOf("/")) || "/");
        await filesystem.mkdirp(path);
      },
      async rmdir(path) {
        if ((await directory(path)).children.size) throw new GitFilesystemError("ENOTEMPTY", path);
        await filesystem.remove(path);
      },
      stat,
      lstat,
      // POSIX `readlink`: a symbolic link's target, as the kernel stores it.
      async readlink(path) {
        const found = await filesystem.lookup(gitPath(path));
        if (!found) throw new GitFilesystemError("ENOENT", path);
        if (found.kind !== "symlink") throw new GitFilesystemError("EINVAL", path);
        return found.target;
      },
      async symlink(_target, path) {
        throw new GitFilesystemError("ENOTSUP", path);
      },
      realpath: (path) => realpath(filesystem, path),
    },
  };
}
