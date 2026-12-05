import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { GitFilesystem } from "../../src/git-types.ts";
import { nodeGitFilesystem } from "../../src/node-filesystem.ts";

/**
 * `nodeGitFilesystem` below `root` as a case-insensitive filesystem shows it, such as macOS's
 * default or a Linux casefold directory: a name finds the entry stored under any case, and a new
 * entry keeps the case it was created with. Native Git cannot run on it, so tests compare with
 * native Git's results recorded on a real ext4 casefold directory (`chattr +F`).
 */
export function caseInsensitive(root: string): GitFilesystem {
  const stored = (path: string) => {
    if (!path.startsWith(`${root}/`)) return path;
    let found = root;
    for (const name of path.slice(root.length + 1).split("/")) {
      const folded = name.toLowerCase();
      const match = existsSync(join(found, name))
        ? name
        : (listing(found).find((entry) => entry.toLowerCase() === folded) ?? name);
      found = join(found, match);
    }
    return found;
  };
  const node = nodeGitFilesystem.promises;
  return {
    caller: nodeGitFilesystem.caller,
    promises: {
      readFile: async (path, encoding) => node.readFile(stored(path), encoding),
      writeFile: async (path, data, options) => node.writeFile(stored(path), data, options),
      rename: async (from, to) => node.rename(stored(from), stored(to)),
      unlink: async (path) => node.unlink(stored(path)),
      readdir: async (path) => node.readdir(stored(path)),
      mkdir: async (path) => node.mkdir(stored(path)),
      rmdir: async (path) => node.rmdir(stored(path)),
      stat: async (path) => node.stat(stored(path)),
      lstat: async (path) => node.lstat(stored(path)),
      readlink: async (path) => node.readlink(stored(path)),
      symlink: async (target, path) => node.symlink(target, stored(path)),
      realpath: async (path) => node.realpath(stored(path)),
    },
  };
}

function listing(path: string) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
