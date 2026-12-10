import { expect, test } from "bun:test";
import { EACCES, EROFS, SUCCESS } from "../core/control/errno.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import { O_TRUNC } from "../core/wasi/preview1-flags.js";
import { TestVfs } from "./vfs-test-fs.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";

// Reopening a file through /dev/fd/N or /proc/self/fd/N is a fresh open of its inode, as on Linux:
// a read-only mount refuses a write or O_TRUNC reopen with EROFS, and the inode's mode refuses one
// with EACCES, even though the source descriptor is read-only in both cases.

const ROOT = 3;
const CONTENT = "hello";
const PREFIXES = ["dev/fd", "proc/self/fd"] as const;
const REOPENS = [
  { access: "write", oflags: 0, base: RIGHT_FD_WRITE },
  { access: "read, truncating", oflags: O_TRUNC, base: RIGHT_FD_READ },
  { access: "read", oflags: 0, base: RIGHT_FD_READ },
] as const;

/** Each reopen of `path`'s read-only descriptor, and the file's size afterwards. */
function reopenEach(fs: TestVfs, path: string, file: string) {
  const host = createPathOpenHost(fs);
  const source = host.openRaw(ROOT, path, { base: RIGHT_FD_READ });
  expect(source.errno).toBe(SUCCESS);
  const results = PREFIXES.flatMap((prefix) =>
    REOPENS.map((reopen) => {
      const { errno, fd } = host.openRaw(ROOT, `${prefix}/${source.fd}`, {
        oflags: reopen.oflags,
        base: reopen.base,
        inheriting: 0n,
      });
      if (errno === SUCCESS) host.close(fd);
      return { prefix, access: reopen.access, errno };
    }),
  );
  host.close(source.fd);
  const handle = fs.lookupHandle(file, true);
  return { results, size: handle === undefined ? undefined : fs.stat(handle).size };
}

/** What Linux answers for each reopen when a write is refused with `refusal`. */
function linux(refusal: number) {
  return PREFIXES.flatMap((prefix) =>
    REOPENS.map((reopen) => ({
      prefix,
      access: reopen.access,
      errno: reopen.access === "read" ? SUCCESS : refusal,
    })),
  );
}

test("a write or O_TRUNC reopen of a file on a read-only mount fails with EROFS", () => {
  const fs = new TestVfs({ readOnlyBindAt: "/ro" });
  fs.writeFile("/file", CONTENT);
  expect(reopenEach(fs, "ro/file", "/file")).toEqual({
    results: linux(EROFS),
    size: CONTENT.length,
  });
});

test("a write or O_TRUNC reopen of a file the caller cannot write fails with EACCES", () => {
  const fs = new TestVfs();
  fs.writeFile("/file", CONTENT, 0o444);
  expect(reopenEach(fs, "file", "/file")).toEqual({
    results: linux(EACCES),
    size: CONTENT.length,
  });
});
