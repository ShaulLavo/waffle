import { expect, test, setDefaultTimeout } from "bun:test";
import type { FileHandle } from "../core/filesystem.js";
import { encodePathBytes, pathByteLength } from "../core/path-bytes.js";
import { encodeBytePath } from "../vfs/bytes.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno } from "../vfs/errno.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { PATH_MAX } from "../vfs/types.js";
import { TestVfs } from "./vfs-test-fs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const encoder = new TextEncoder();

/** Raw link targets, including escaped bytes that are not UTF-8, spelled as canonical paths. */
const targets = [
  "ascii",
  "\u007f\u0080\u07ff\u0800\uffff",
  "\udc80",
  "\udcff",
  "\udced\udca0\udc80",
  "\ud800\udc00",
  "\udbff\udfff",
  "a😀b",
  "\udc80a\udcff",
  "./missing//../a\\b",
  '\u0001\t\n\r"\\',
  "\udc80\udc81\ufffd",
];

function link(fs: TestVfs, name: string, target: string): number {
  const resolved = fs.resolve(fs.preopen("/"), name, false);
  if (typeof resolved === "number") throw new Error(`resolve ${name}: ${resolved}`);
  return fs.symlink(resolved, target);
}

function linkHandle(fs: TestVfs, name: string): FileHandle {
  const handle = fs.lookupHandle(`/${name}`, false);
  if (handle === undefined) throw new Error(`missing link ${name}`);
  return handle;
}

test.each(targets)("a link's size, readlink and listing keep the raw target %j", (target) => {
  const fs = new TestVfs();
  try {
    expect(link(fs, "l", target)).toBe(0);
    const handle = linkHandle(fs, "l");
    const stat = fs.stat(handle);
    expect(stat.kind).toBe("symlink");
    expect(stat.size).toBe(pathByteLength(target));
    expect(fs.readlink(handle)).toBe(target);
    const listed = fs.readdir(fs.preopen("/")).find((entry) => entry.name === "l");
    expect(listed?.kind).toBe("symlink");
  } finally {
    fs.close();
  }
});

test("empty, NUL-bearing and over-PATH_MAX link targets are refused without an entry", () => {
  const fs = new TestVfs();
  try {
    const refusals: [string, number][] = [
      ["", 44],
      ["\0", 28],
      ["a\0b", 28],
      ["a".repeat(PATH_MAX + 1), 37],
    ];
    for (const [index, [target, errno]] of refusals.entries()) {
      expect(link(fs, `bad${index}`, target)).toBe(errno);
      expect(fs.lookupHandle(`/bad${index}`, false)).toBeUndefined();
    }
    expect(link(fs, "longest", "a".repeat(PATH_MAX))).toBe(0);
    expect(fs.stat(linkHandle(fs, "longest")).size).toBe(PATH_MAX);
  } finally {
    fs.close();
  }
});

test("symlink size charges each escaped byte once alongside UTF-8 scalars", () => {
  const fs = new TestVfs();
  try {
    let seed = 68;
    for (let sample = 0; sample < 256; sample++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      // Code point 0 is not a pathname byte; every other scalar is.
      const text = String.fromCodePoint(seed % 0xd800 || 1, 0x10000 + (seed >>> 16), sample || 1);
      const target = text + String.fromCharCode(0xdc80 + (sample % 128));
      expect(link(fs, `s${sample}`, target)).toBe(0);
      const handle = linkHandle(fs, `s${sample}`);
      expect(fs.stat(handle).size).toBe(encoder.encode(text).length + 1);
      expect(fs.readlink(handle)).toBe(target);
    }
  } finally {
    fs.close();
  }
});

test("file and directory sizing keeps logical file sizes", () => {
  const fs = new TestVfs();
  try {
    fs.writeFile("/file", new Uint8Array([1, 2]));
    const file = fs.lookupHandle("/file")!;
    expect(fs.stat(file).size).toBe(2);
    expect(fs.resize(file, 9, true)).toBe(0);
    expect(fs.stat(file).size).toBe(9);
    fs.mkdirp("/directory");
    expect(fs.stat(fs.lookupHandle("/directory")!).size).toBe(0);
  } finally {
    fs.close();
  }
});

async function tmpfsWithBudget(maxBytes: number) {
  const budget = new TmpfsBudget(maxBytes);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const driver = new TmpfsDriver({ volumeId: "symlink-sizing", budget, rootMode: 0o755 });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  return { budget, engine };
}

async function symlinkAt(engine: VfsEngine, target: string, path: string): Promise<void> {
  const parent = await engine.openParentRootForPath(encodeBytePath(path));
  try {
    await parent.parentRoot.symlink(encodePathBytes(target), parent.leaf);
  } finally {
    await parent.parentRoot.close();
  }
}

async function unlinkAt(engine: VfsEngine, path: string): Promise<void> {
  const parent = await engine.openParentRootForPath(encodeBytePath(path));
  try {
    await parent.parentRoot.unlink(parent.leaf);
  } finally {
    await parent.parentRoot.close();
  }
}

test("the tmpfs budget charges a link's raw target bytes once: exact fit admits, one byte over refuses", async () => {
  // Measure the per-link charge with a one-byte target under an unconstrained budget.
  const probe = await tmpfsWithBudget(1 << 20);
  const empty = probe.budget.used;
  await symlinkAt(probe.engine, "a", "/l");
  const fixed = probe.budget.used - empty - 1;
  await unlinkAt(probe.engine, "/l");
  expect(probe.budget.used).toBe(empty);

  for (const target of ["😀\udc80\u0001", "a".repeat(PATH_MAX)]) {
    const charge = fixed + pathByteLength(target);
    const exact = await tmpfsWithBudget(empty + charge);
    expect(exact.budget.used).toBe(empty);
    await symlinkAt(exact.engine, target, "/l");
    expect(exact.budget.used).toBe(empty + charge);
    expect((await exact.engine.statPath("/l", { follow: false })).size).toBe(
      BigInt(pathByteLength(target)),
    );
    await unlinkAt(exact.engine, "/l");
    expect(exact.budget.used).toBe(empty);

    const over = await tmpfsWithBudget(empty + charge - 1);
    await expect(symlinkAt(over.engine, target, "/l")).rejects.toMatchObject({
      errno: Errno.ENOSPC,
    });
    expect(over.budget.used).toBe(empty);
    await expect(over.engine.statPath("/l", { follow: false })).rejects.toMatchObject({
      errno: Errno.ENOENT,
    });
  }
});
