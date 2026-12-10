import { afterEach, expect, test } from "bun:test";
import {
  EEXIST,
  EISDIR,
  EINVAL,
  ENOENT,
  ENOSYS,
  ENOTDIR,
  ENOTSUP,
  SUCCESS,
} from "../core/control/errno.js";
import {
  TtyDeviceKind,
  type CooperativePath,
  type CooperativePathLease,
  type CooperativeResolveOptions,
  type FileSystem,
  type ResolvedPath,
} from "../core/filesystem.js";
import { NodeKinds } from "../core/node-kinds.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";
import { TestVfs } from "./vfs-test-fs.js";

// Every open here goes through the guest imports (`wasi.imports()`), so the errno checked is the
// one a guest sees, including the import wrapper's mapping of a refused resolve() result.

const ROOT = 3;
const O_CREAT = 1;
const O_EXCL = 4;
const EXCLUSIVE = O_CREAT | O_EXCL;
const MISSING_FIELD = Symbol("missing trailingSlash");
const INVALID_TRAILING_SLASHES: readonly unknown[] = [1, "true", null, undefined, MISSING_FIELD];

type ResolveResult = ReturnType<FileSystem["resolve"]>;
type PathRecord = Exclude<ResolveResult, number>;

/** A filesystem holding `/file` whose resolve() and resolveCooperative() can hand core forged
 * records once seeding is done, as a misbehaving embedder would. */
class ForgingVfs extends TestVfs {
  forgeResolve: ((record: PathRecord) => unknown) | undefined;
  forgeLease: ((result: CooperativePath) => unknown) | undefined;
  override resolve(
    directory: number,
    path: string,
    followFinal?: boolean,
    rooted?: boolean,
  ): ResolvedPath | number {
    const result = super.resolve(directory, path, followFinal, rooted);
    if (typeof result === "number" || this.forgeResolve === undefined) return result;
    // The declared return type cannot stop a wrong value at runtime; that is what is tested.
    return this.forgeResolve(result) as ResolvedPath;
  }
  override resolveCooperative(
    directory: number,
    path: string,
    followFinal: boolean,
    options: CooperativeResolveOptions,
  ): CooperativePathLease | number {
    const lease = super.resolveCooperative(directory, path, followFinal, options);
    const forge = this.forgeLease;
    if (typeof lease === "number" || forge === undefined) return lease;
    return { result: forge(lease.result) as CooperativePath, release: () => lease.release() };
  }
}

const filesystems: TestVfs[] = [];
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close();
});

function seeded(): ForgingVfs {
  const fs = new ForgingVfs();
  filesystems.push(fs);
  fs.writeFile("/file", "data");
  return fs;
}

function forgingResolve(fs: ForgingVfs, forge: (record: PathRecord) => unknown): ForgingVfs {
  fs.forgeResolve = forge;
  return fs;
}

function forgingLease(fs: ForgingVfs, forge: (result: CooperativePath) => unknown): ForgingVfs {
  fs.forgeLease = forge;
  return fs;
}

function reportingTrailingSlash(value: unknown) {
  return ({ parent, name, node }: PathRecord) =>
    value === MISSING_FIELD ? { parent, name, node } : { parent, name, node, trailingSlash: value };
}

test("a boolean trailingSlash keeps the create, exclusive-create and refused-open answers", () => {
  const real = createPathOpenHost(seeded());
  expect(real.openRaw(ROOT, "file", { oflags: EXCLUSIVE }).errno).toBe(EEXIST);
  // O_CREAT with a trailing slash is EISDIR before the last component matters, as on Linux.
  expect(real.openRaw(ROOT, "file/", { oflags: EXCLUSIVE }).errno).toBe(EISDIR);
  expect(real.openRaw(ROOT, "absent/", { oflags: O_CREAT }).errno).toBe(EISDIR);
  expect(real.openRaw(ROOT, "absent").errno).toBe(ENOENT);
  const created = seeded();
  expect(createPathOpenHost(created).openRaw(ROOT, "new", { oflags: O_CREAT }).errno).toBe(SUCCESS);
  expect(created.readFile("/new")).toBeDefined();
  for (const reported of [true, false]) {
    const host = createPathOpenHost(forgingResolve(seeded(), reportingTrailingSlash(reported)));
    expect(host.openRaw(ROOT, "file", { oflags: EXCLUSIVE }).errno).toBe(
      reported ? EISDIR : EEXIST,
    );
    expect(host.openRaw(ROOT, "absent", { oflags: O_CREAT }).errno).toBe(
      reported ? EISDIR : SUCCESS,
    );
  }
});

test("a trailingSlash other than true or false is refused with EINVAL", () => {
  for (const reported of INVALID_TRAILING_SLASHES) {
    const inner = seeded();
    const host = createPathOpenHost(forgingResolve(inner, reportingTrailingSlash(reported)));
    expect(host.openRaw(ROOT, "file", { oflags: EXCLUSIVE }).errno).toBe(EINVAL);
    expect(host.openRaw(ROOT, "absent").errno).toBe(EINVAL);
    expect(host.openRaw(ROOT, "new", { oflags: O_CREAT }).errno).toBe(EINVAL);
    expect(host.openCooperative("new", { oflags: O_CREAT }).errno).toBe(EINVAL);
    expect(inner.readFile("/new")).toBeUndefined();
  }
});

test("a resolve() result that is not a path record is refused with EINVAL", () => {
  for (const result of [null, undefined, "file", true]) {
    const host = createPathOpenHost(forgingResolve(seeded(), () => result));
    expect(host.openRaw(ROOT, "file", { oflags: EXCLUSIVE }).errno).toBe(EINVAL);
    expect(host.openRaw(ROOT, "absent").errno).toBe(EINVAL);
    expect(host.openCooperative("file").errno).toBe(EINVAL);
  }
});

/** A record whose trailingSlash reads false the first time and 1 after; `reads` counts reads. */
function shiftingRecord(record: PathRecord | CooperativePath, reads: number[]) {
  const index = reads.length;
  reads.push(0);
  return {
    ...record,
    get trailingSlash() {
      const count = reads[index] ?? 0;
      reads[index] = count + 1;
      return count === 0 ? false : 1;
    },
  };
}

test("core reads an embedder's trailingSlash once and uses the value it checked", () => {
  const reads: number[] = [];
  const host = createPathOpenHost(
    forgingResolve(seeded(), (record) => shiftingRecord(record, reads)),
  );
  expect(host.openRaw(ROOT, "file", { oflags: EXCLUSIVE }).errno).toBe(EEXIST);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((count) => count === 1)).toBe(true);
});

test("core reads a cooperative lease result once and uses the value it checked", () => {
  const reads: number[] = [];
  const host = createPathOpenHost(
    forgingLease(seeded(), (result) => shiftingRecord(result, reads)),
  );
  expect(host.openCooperative("file", { oflags: EXCLUSIVE }).errno).toBe(EEXIST);
  expect(reads).toEqual([1]);
  const refused = createPathOpenHost(
    forgingLease(seeded(), (result) => ({ ...result, trailingSlash: 1 })),
  );
  expect(refused.openCooperative("file").errno).toBe(ENOTSUP);
});

/** A filesystem whose only node is a terminal device; `mutate` flips the issued record's
 * trailingSlash to true while core stats the node. */
function terminalFilesystem(trailingSlash: unknown, mutate = false): FileSystem {
  const unexpected = (): never => {
    throw new Error("unexpected filesystem call");
  };
  let issued: { parent: number; name: string; node: number; trailingSlash: unknown } | undefined;
  return {
    write: unexpected,
    append: unexpected,
    seek: unexpected,
    resize: unexpected,
    truncateInode: unexpected,
    setTimes: unexpected,
    readdir: unexpected,
    readdirPage: unexpected,
    create: unexpected,
    createFifo: unexpected,
    bindSocket: unexpected,
    unbindSocket: unexpected,
    connectSocket: unexpected,
    link: unexpected,
    realpath: unexpected,
    probe: unexpected,
    symlink: unexpected,
    readlink: unexpected,
    removePath: unexpected,
    rename: unexpected,
    read: unexpected,
    preopen: () => 99,
    retain: (handle) => handle,
    release() {},
    resolve: () => {
      issued = { parent: 99, name: "tty", node: 0, trailingSlash };
      return issued as ResolveResult;
    },
    stat: () => {
      if (mutate && issued) issued.trailingSlash = true;
      return {
        kind: NodeKinds.FILE,
        ino: 5,
        nlink: 1,
        size: 0,
        atime: 0n,
        mtime: 0n,
        ctime: 0n,
        ttyDevice: { kind: TtyDeviceKind.TTY },
      };
    },
  };
}

test("a terminal device path uses the trailingSlash core checked", () => {
  // No terminal opener is installed, so a path the slash does not refuse reaches ENOSYS.
  for (const [trailingSlash, errno] of [
    [true, ENOTDIR],
    [false, ENOSYS],
    [1, EINVAL],
    ["true", EINVAL],
  ] as const) {
    const host = createPathOpenHost(terminalFilesystem(trailingSlash));
    expect(host.openRaw(ROOT, "tty", { dirflags: 0 }).errno).toBe(errno);
  }
  const mutated = createPathOpenHost(terminalFilesystem(false, true));
  expect(mutated.openRaw(ROOT, "tty", { dirflags: 0 }).errno).toBe(ENOSYS);
});
