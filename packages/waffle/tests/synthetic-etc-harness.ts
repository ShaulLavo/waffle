// A Preview 1 harness over a real VFS for the synthetic /etc file tests.
import { expect } from "bun:test";
import { Wasi } from "../core/wasi";
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL } from "../core/rights";
import { guestModule } from "./fixtures/publication-wasm";
import { TestVfs } from "./vfs-test-fs";

type WasiCall = (...args: (number | bigint)[]) => number;

/** A fresh real VFS (empty tmpfs root) for one test. */
export function testFs(machineId?: string): TestVfs {
  return new TestVfs(machineId === undefined ? {} : { machineId });
}

export function symlink(fs: TestVfs, name: string, target: string): void {
  const resolved = fs.resolve(fs.preopen("/"), name, false);
  if (typeof resolved === "number") throw new Error(`resolve ${name}: ${resolved}`);
  expect(fs.symlink(resolved, target)).toBe(0);
}

export function rootNames(fs: TestVfs): string[] {
  return fs
    .readdir(fs.preopen("/"))
    .map((entry) => entry.name)
    .filter((name) => name !== "." && name !== "..");
}

export const RIGHTS_RDONLY = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL | RIGHT_FD_FILESTAT_GET;

const probeWasmModule = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
]);

export interface WasiHarness {
  readonly wasi: Wasi;
  readonly memory: WebAssembly.Memory;
  readonly exports: Record<string, WasiCall>;
  readonly fsImports: Record<string, WasiCall>;
  readonly rootFd: number;
  writeStr(offset: number, text: string): number;
  readStr(offset: number, length: number): string;
  openPath(
    dirFd: number,
    path: string,
    opts?: {
      dirflags?: number;
      oflags?: number;
      rightsBase?: bigint;
      rightsInheriting?: bigint;
      fdflags?: number;
    },
  ): { errno: number; fd: number };
  readAll(fd: number): { errno: number; text: string };
}

export function createHarness(
  fs: TestVfs,
  options?: { machineId?: string; preopens?: Record<string, string> },
): WasiHarness {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: ["test"],
    env: {},
    fs,
    machineId: options?.machineId,
    preopens: options?.preopens ?? { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const instance = new WebAssembly.Instance(probeWasmModule, wasi.imports(probeWasmModule));
  wasi.start(instance);
  const exports = wasi.imports(
    guestModule("wasi_snapshot_preview1", [
      {
        name: "path_open",
        parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
      },
      { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
      { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
      { name: "fd_pread", parameters: ["i32", "i32", "i32", "i64", "i32"] },
      { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
      { name: "fd_tell", parameters: ["i32", "i32"] },
      { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
      { name: "fd_filestat_get", parameters: ["i32", "i32"] },
      { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
    ]),
  ).wasi_snapshot_preview1 as Record<string, WasiCall>;
  const fsImports = wasi.imports(
    guestModule("runtime_fs", [
      { name: "path_permissions_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
      { name: "path_realpath", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
      { name: "path_probe", parameters: ["i32", "i32", "i32", "i32", "i32"] },
    ]),
  ).runtime_fs as Record<string, WasiCall>;
  // Bind memory onto wasi after building both import maps
  wasi.start(new WebAssembly.Instance(probeWasmModule, wasi.imports(probeWasmModule)));
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = () => new Uint8Array(memory.buffer);
  const view = () => new DataView(memory.buffer);
  const writeStr = (offset: number, text: string): number => {
    const encoded = encoder.encode(text);
    bytes().set(encoded, offset);
    return encoded.length;
  };
  const readStr = (offset: number, length: number): string =>
    decoder.decode(bytes().subarray(offset, offset + length));
  const openPath = (
    dirFd: number,
    path: string,
    opts: {
      dirflags?: number;
      oflags?: number;
      rightsBase?: bigint;
      rightsInheriting?: bigint;
      fdflags?: number;
    } = {},
  ) => {
    const pathLen = writeStr(1024, path);
    const errno = exports.path_open!(
      dirFd,
      opts.dirflags ?? 1,
      1024,
      pathLen,
      opts.oflags ?? 0,
      opts.rightsBase ?? RIGHTS_RDONLY,
      opts.rightsInheriting ?? 0n,
      opts.fdflags ?? 0,
      2048,
    );
    return { errno, fd: view().getUint32(2048, true) };
  };
  const readAll = (fd: number) => {
    let text = "";
    for (;;) {
      view().setUint32(4096, 4200, true);
      view().setUint32(4100, 64, true);
      const errno = exports.fd_read!(fd, 4096, 1, 4120);
      if (errno !== 0) return { errno, text };
      const count = view().getUint32(4120, true);
      if (count === 0) return { errno: 0, text };
      text += readStr(4200, count);
    }
  };
  return { wasi, memory, exports, fsImports, rootFd: 3, writeStr, readStr, openPath, readAll };
}
