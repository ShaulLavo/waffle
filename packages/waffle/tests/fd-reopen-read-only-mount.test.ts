import { expect, test } from "bun:test";
import { EACCES, EISDIR, EROFS, SUCCESS } from "../core/control/errno.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import { O_DIRECTORY, O_TRUNC } from "../core/wasi/preview1-flags.js";
import { Errno } from "../vfs/errno.js";
import { OpenFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js";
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

/** Each O_TRUNC reopen of `path`'s descriptor through both names, opened with `oflags`. */
function truncatingReopens(fs: TestVfs, path: string, oflags = 0) {
  const host = createPathOpenHost(fs);
  const source = host.openRaw(ROOT, path, { oflags, base: RIGHT_FD_READ });
  expect(source.errno).toBe(SUCCESS);
  const results = PREFIXES.map((prefix) => {
    const reopened = host.openRaw(ROOT, `${prefix}/${source.fd}`, {
      oflags: O_TRUNC,
      base: RIGHT_FD_READ,
      inheriting: 0n,
    });
    if (reopened.errno === SUCCESS) host.close(reopened.fd);
    return { prefix, errno: reopened.errno };
  });
  host.close(source.fd);
  return results;
}

test("an O_TRUNC reopen of a directory fails with EISDIR on a writable or read-only mount", () => {
  const fs = new TestVfs({ readOnlyBindAt: "/ro" });
  fs.mkdirp("/dir");
  for (const path of ["dir", "ro/dir"]) {
    const observed = { path, results: truncatingReopens(fs, path, O_DIRECTORY) };
    const linux = { path, results: PREFIXES.map((prefix) => ({ prefix, errno: EISDIR })) };
    expect(observed).toEqual(linux);
  }
});

test("an O_TRUNC reopen of a 0444 file on a read-only mount fails with EROFS, not EACCES", () => {
  const fs = new TestVfs({ readOnlyBindAt: "/ro" });
  fs.writeFile("/locked", CONTENT, 0o444);
  expect(truncatingReopens(fs, "ro/locked")).toEqual(
    PREFIXES.map((prefix) => ({ prefix, errno: EROFS })),
  );
  const handle = fs.lookupHandle("/locked", true);
  expect(handle === undefined ? undefined : fs.stat(handle).size).toBe(CONTENT.length);
});

test("the kernel refuses a write or O_TRUNC reopen of a directory descriptor with EISDIR", () => {
  // The guest refuses these before they reach the kernel, so this drives the kernel's own check.
  const fs = new TestVfs({ readOnlyBindAt: "/ro" });
  fs.mkdirp("/dir");
  const rootFd = fs.kernelFd(fs.preopen("/"));
  const openAt = (flags: number, fd: number, path?: string) => {
    const name = path === undefined ? undefined : new TextEncoder().encode(path);
    const reply = fs.client.invokeSync(VfsOpcode.OPENAT, flags, BigInt(fd), 0n, 0n, name);
    if (reply.errno === 0) opened.push(Number(reply.res));
    return reply.errno;
  };
  const opened: number[] = [];
  const reopens = {
    truncating: OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ | OpenFlagBit.TRUNCATE,
    writing: OpenFlagBit.EMPTY_PATH | OpenFlagBit.WRITE,
    reading: OpenFlagBit.EMPTY_PATH | OpenFlagBit.READ | OpenFlagBit.DIRECTORY,
  };
  try {
    for (const path of ["dir", "ro/dir"]) {
      expect(openAt(OpenFlagBit.READ | OpenFlagBit.DIRECTORY, rootFd, path)).toBe(0);
      const directoryFd = opened.at(-1)!;
      const errnos = Object.fromEntries(
        Object.entries(reopens).map(([name, flags]) => [name, openAt(flags, directoryFd)]),
      );
      expect({ path, errnos }).toEqual({
        path,
        errnos: { truncating: Errno.EISDIR, writing: Errno.EISDIR, reading: 0 },
      });
    }
  } finally {
    for (const fd of opened) fs.client.closeFdSync(fd);
    fs.close();
  }
});
