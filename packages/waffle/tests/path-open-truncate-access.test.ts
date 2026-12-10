import { expect, test } from "bun:test";
import { EACCES, EROFS, SUCCESS } from "../core/control/errno.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js";
import { O_TRUNC } from "../core/wasi/preview1-flags.js";
import { TestVfs } from "./vfs-test-fs.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";

// The kernel's open applies a guest path_open's O_TRUNC: it asks for write permission on the
// file, as Linux's build_open_flags does, and empties it even when the open is read-only. These
// cases pin both halves on every guest route, as an unprivileged caller.

const ROOT = 3;
const CONTENT = "hello";
const READ_ONLY = 0o444;
const WRITE_ONLY = 0o222;

function fixture(options: ConstructorParameters<typeof TestVfs>[0] = {}) {
  const fs = new TestVfs(options);
  const host = createPathOpenHost(fs);
  /** An O_TRUNC open of `path` with `base` rights: its errno, and the file's size afterwards. */
  const truncatingOpen = (path: string, base: bigint, file = path) => {
    const { errno, fd } = host.openRaw(ROOT, path, { oflags: O_TRUNC, base, inheriting: 0n });
    if (errno === SUCCESS) host.close(fd);
    const handle = fs.lookupHandle(`/${file}`, true);
    return { errno, size: handle === undefined ? undefined : fs.stat(handle).size };
  };
  return { fs, host, truncatingOpen };
}

test("a read-only O_TRUNC open of a file the caller cannot write fails and keeps its bytes", () => {
  const f = fixture();
  f.fs.writeFile("/locked", CONTENT, READ_ONLY);
  expect(f.truncatingOpen("locked", RIGHT_FD_READ)).toEqual({
    errno: EACCES,
    size: CONTENT.length,
  });
});

test("an O_TRUNC reopen through a descriptor name checks the file, not the source descriptor", () => {
  for (const prefix of ["dev/fd", "proc/self/fd"]) {
    const f = fixture();
    f.fs.writeFile("/locked", CONTENT);
    const source = f.host.openRaw(ROOT, "locked", { base: RIGHT_FD_READ | RIGHT_FD_WRITE });
    expect(source.errno).toBe(SUCCESS);
    f.fs.lookup("/locked")!.mode = READ_ONLY;
    const reopened = f.truncatingOpen(`${prefix}/${source.fd}`, RIGHT_FD_READ, "locked");
    expect({ prefix, ...reopened }).toEqual({ prefix, errno: EACCES, size: CONTENT.length });
    f.host.close(source.fd);
  }
});

test("an O_TRUNC open on a read-only mount fails with EROFS and keeps the bytes", () => {
  const f = fixture({ readOnlyBindAt: "/ro" });
  f.fs.writeFile("/file", CONTENT);
  expect(f.truncatingOpen("ro/file", RIGHT_FD_READ, "file")).toEqual({
    errno: EROFS,
    size: CONTENT.length,
  });
});

test("a write-only O_TRUNC open empties a file the caller can write but not read", () => {
  const f = fixture();
  f.fs.writeFile("/drop", CONTENT, WRITE_ONLY);
  expect(f.truncatingOpen("drop", RIGHT_FD_WRITE)).toEqual({ errno: SUCCESS, size: 0 });
});

test("a read-only O_TRUNC open empties a file the caller can write", () => {
  const f = fixture();
  f.fs.writeFile("/file", CONTENT);
  expect(f.truncatingOpen("file", RIGHT_FD_READ)).toEqual({ errno: SUCCESS, size: 0 });
});

test("another granted reference to an open file carries O_TRUNC to its own open", () => {
  const f = fixture();
  f.fs.writeFile("/file", CONTENT);
  const authority = (f.host.wasi.descriptors.get(ROOT)!.resource as { handle: number }).handle;
  const grant = { base: RIGHT_FD_READ, inheriting: 0n, authority };
  const node = f.fs.resolveAbsolute("/file").node!;
  const first = f.fs.retain(node, { access: "read", grant });
  const second = f.fs.retain(first, { access: "read", truncate: true, grant });
  expect(f.fs.stat(second).size).toBe(0);
  f.fs.release(second);
  f.fs.release(first);
});
