import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsRuntimeClient, fsErrno } from "../vfs/runtime-bridge.js";
import { FilesystemError } from "../core/filesystem.js";
import { Wasi } from "../core/wasi.js";
import { TestVfs } from "./vfs-test-fs.js";
import { snapshot } from "./fixtures/installer-symlinks-support.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cleanup: (() => void | Promise<void>)[] = [];
const encoder = new TextEncoder();
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
function resolved(fs: TestVfs, path: string) {
  const value = fs.resolveAbsolute(path);
  if (typeof value === "number") throw new FilesystemError(value);
  return value;
}
function link(fs: TestVfs, path: string, target: string) {
  expect(fs.symlink(resolved(fs, path), target)).toBe(0);
}
function seed() {
  const fs = new TestVfs();
  cleanup.push(() => fs.close());
  fs.writeFile("/a/b/note.txt", "ordinary text");
  fs.mkdirp("/a/base");
  link(fs, "/link", "a/b");
  link(fs, "/relay", "a");
  link(fs, "/nested", "relay/base");
  link(fs, "/nested-bad", "relay/target-missing");
  link(fs, "/bad", "a/missing/dir");
  link(fs, "/last", "a/missing");
  link(fs, "/file-leaf", "./a//b/../new.txt");
  link(fs, "/file-bad", "a/absent/new.txt");
  link(fs, "/file-link", "a/b/note.txt");
  return fs;
}
async function fixture() {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  cleanup.push(() => page.dispose());
  await page.writeFile("/a/b/note.txt", "ordinary text");
  await page.mkdirp("/a/base");
  const fs = new VfsRuntimeClient(page.fork());
  cleanup.push(() => fs.dispose());
  const root = fs.preopen("/");
  const addLink = (path: string, target: string) => {
    const value = fs.resolve(root, path.slice(1), false);
    if (typeof value === "number") throw new FilesystemError(value);
    expect(fs.symlink(value, target)).toBe(0);
  };
  for (const [path, target] of [
    ["/link", "a/b"],
    ["/relay", "a"],
    ["/nested", "relay/base"],
    ["/nested-bad", "relay/target-missing"],
    ["/bad", "a/missing/dir"],
    ["/last", "a/missing"],
    ["/file-leaf", "./a//b/../new.txt"],
    ["/file-bad", "a/absent/new.txt"],
    ["/file-link", "a/b/note.txt"],
  ] as const)
    addLink(path, target);
  const state = async () => {
    const root = await page.lookup("/");
    if (root?.kind !== "dir") throw new Error("missing root directory");
    const paths = Array.from(root.children.keys())
      .filter((name) => !["dev", "proc", "run"].includes(name))
      .map((name) => `/${name}`);
    const visit = async (path: string): Promise<unknown> => {
      const entry = await page.lookup(path);
      if (entry?.kind !== "dir") return entry;
      const children = await Promise.all(
        Array.from(entry.children.keys(), (name) => visit(`${path}/${name}`)),
      );
      return { entry, children };
    };
    return Promise.all(paths.map(visit));
  };
  const write = (path: string, exclusive = false) =>
    page.writeFile(path, "new text", { exclusive });
  return { page, fs, addLink, state, write };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function expectErrno(action: () => Promise<unknown>, errno: number) {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeDefined();
  expect(fsErrno(failure)).toBe(errno);
}
async function rejected(f: Fixture, action: () => Promise<unknown>, errno: number) {
  const before = await f.state();
  await expectErrno(action, errno);
  expect(await f.state()).toEqual(before);
}

test.each(["/last", "/bad", "/bad/explicit", "/nested-bad/new", "/fresh/../bad"])(
  "D3 VFS refuses missing target directories %s with no attached pending nodes",
  async (path) => {
    const f = await fixture();
    await rejected(f, () => f.page.mkdirp(path), 44);
    expect(await f.page.lookup("/fresh")).toBeUndefined();
    expect(await f.page.lookup("/a/missing")).toBeUndefined();
    expect(await f.page.lookup("/a/target-missing")).toBeUndefined();
  },
);

test("D3 VFS creates explicit suffixes after existing nested targets", async () => {
  const f = await fixture();
  const original = await f.page.lookup("/link");
  const file = await f.page.lookup("/a/b/note.txt");
  await f.page.mkdirp("/nested/new/deep");
  await f.page.mkdirp("/link/../fresh/leaf");
  await f.write("/link/explicit/child.txt");
  expect((await f.page.lookup("/a/base/new/deep"))?.kind).toBe("dir");
  expect((await f.page.lookup("/a/fresh/leaf"))?.kind).toBe("dir");
  expect(await f.page.lookup("/fresh")).toBeUndefined();
  expect(await f.page.readText("/a/b/explicit/child.txt")).toBe("new text");
  expect(await f.page.lookup("/link")).toEqual(original);
  expect(await f.page.lookup("/a/b/note.txt")).toEqual(file);
  expect(await f.page.readText("/a/b/note.txt")).toBe("ordinary text");
  expect(original).toMatchObject({ kind: "symlink", target: "a/b" });
});

test("D3 VFS permits a final file referent but not its missing parent chain", async () => {
  const f = await fixture();
  const leaf = await f.page.lookup("/file-leaf");
  await f.write("/file-leaf");
  expect(await f.page.readText("/a/new.txt")).toBe("new text");
  expect(await f.page.lookup("/file-leaf")).toEqual(leaf);
  expect(leaf).toMatchObject({ kind: "symlink", target: "./a//b/../new.txt" });
  await rejected(f, () => f.write("/file-bad"), 44);
  await rejected(f, () => f.write("/bad/explicit.txt"), 44);
  await rejected(f, () => f.write("/file-link", true), 20);
  await rejected(f, () => f.write("/file-bad", true), 20);
  await rejected(f, () => f.page.mkdirp("/file-link/child"), 54);
  await rejected(f, () => f.write("/file-link/child"), 54);
  await rejected(f, () => f.page.mkdirp("/file-link"), 54);
});

test("D3 VFS configured preopen uses the directory rule", async () => {
  const f = await fixture();
  const preopen = async (path: string) => f.fs.preopen(path);
  await rejected(f, () => preopen("/last"), 44);
  await rejected(f, () => preopen("/nested-bad/new"), 44);
  await f.page.mkdirp("/nested/configured");
  await preopen("/nested/configured");
  expect((await f.page.lookup("/a/base/configured"))?.kind).toBe("dir");
});

test("D3 VFS keeps target suffix provenance across dotdot and absolute expansion", async () => {
  const f = await fixture();
  f.addLink("/target-dot", "./a//b/../missing");
  f.addLink("/absolute-bad", "/a/absent");
  f.addLink("/absolute", "/a/b");
  await rejected(f, () => f.page.mkdirp("/target-dot/explicit"), 44);
  await rejected(f, () => f.page.mkdirp("/absolute-bad/explicit"), 44);
  f.addLink("/a/second", "base");
  await f.page.mkdirp("/link/../second/input");
  expect((await f.page.lookup("/a/base/input"))?.kind).toBe("dir");
  await f.page.mkdirp("/absolute/../input");
  expect((await f.page.lookup("/a/input"))?.kind).toBe("dir");
  expect(await f.page.lookup("/input")).toBeUndefined();
});

test("D3 VFS preserves one 40-expansion allowance with explicit creation", async () => {
  const f = await fixture();
  for (let index = 0; index < 41; index++)
    f.addLink(`/chain${index}`, index === 40 ? "a/b" : `chain${index + 1}`);
  await f.page.mkdirp("/chain1/new");
  expect((await f.page.lookup("/a/b/new"))?.kind).toBe("dir");
  await f.write("/chain1/new/explicit.txt");
  expect(await f.page.readText("/a/b/new/explicit.txt")).toBe("new text");
  await rejected(f, () => f.page.mkdirp("/chain0/other"), 32);
  await rejected(f, () => f.write("/chain0/other/file.txt"), 32);
  f.addLink("/nested-limit", "chain1/target-missing");
  await rejected(f, () => f.page.mkdirp("/nested-limit/explicit"), 32);
});

function wasiFixture() {
  const fs = seed(),
    memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/sandbox": "/a" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  cleanup.push(() => wasi.descriptors.dispose());
  const module = guestModule("wasi_snapshot_preview1", [
    { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
    {
      name: "path_open",
      parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
    },
  ]);
  const instance = new WebAssembly.Instance(module, wasi.imports(module));
  wasi.start(instance);
  const bytes = new Uint8Array(memory.buffer),
    view = new DataView(memory.buffer);
  const put = (path: string) => {
    const value = encoder.encode(path);
    bytes.set(value, 2048);
    return value.length;
  };
  const mkdir = (path: string) =>
    guestFunction(instance, "path_create_directory")(3, 2048, put(path));
  const open = (path: string, flags = 1) =>
    guestFunction(instance, "path_open")(3, 1, 2048, put(path), flags, 66n, 0n, 0, 128);
  return { fs, wasi, bytes, view, mkdir, open };
}

test("D3 ordinary Wasm mkdir stays nonrecursive under an actual nonroot preopen", () => {
  const f = wasiFixture();
  link(f.fs, "/a/dir-link", "b");
  link(f.fs, "/a/dir-bad", "absent/dir");
  const before = snapshot(f.fs);
  expect(f.mkdir("dir-bad/child")).toBe(44);
  expect(f.mkdir("dir-link/missing/child")).toBe(44);
  expect(f.mkdir("dir-bad")).toBe(20);
  expect(f.mkdir("../outside")).toBe(63);
  expect(snapshot(f.fs)).toEqual(before);
  expect(f.mkdir("dir-link/explicit")).toBe(0);
  expect(f.fs.lookup("/a/b/explicit")?.kind).toBe("dir");
});

test("D3 ordinary Wasm may create only a final file referent in its authorized existing parent", () => {
  const f = wasiFixture();
  link(f.fs, "/a/leaf", "b/new.txt");
  link(f.fs, "/a/missing-parent", "absent/new.txt");
  link(f.fs, "/a/outside", "../outside.txt");
  const before = snapshot(f.fs),
    descriptors = Array.from({ length: 12 }, (_unused, fd) => f.wasi.descriptors.get(fd));
  f.bytes.fill(0xcc, 128, 132);
  expect(f.open("missing-parent")).toBe(44);
  expect(f.open("outside")).toBe(63);
  expect(f.open("leaf", 5)).toBe(20);
  expect(f.bytes.slice(128, 132)).toEqual(new Uint8Array(4).fill(0xcc));
  expect(Array.from({ length: 12 }, (_unused, fd) => f.wasi.descriptors.get(fd))).toEqual(
    descriptors,
  );
  expect(snapshot(f.fs)).toEqual(before);
  expect(f.open("leaf")).toBe(0);
  expect(f.fs.lookup("/a/b/new.txt")?.kind).toBe("file");
  expect(f.fs.lookup("/a/leaf", false)?.kind).toBe("symlink");
});

test("D3 real page memory worker preserves creation policy and queued writes after refusal", async () => {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  cleanup.push(() => page.dispose());
  await page.writeFile("/a/b/note.txt", "ordinary text");
  const guest = new VfsRuntimeClient(page.fork());
  cleanup.push(() => guest.dispose());
  const root = guest.preopen("/");
  for (const [name, target] of [
    ["link", "a/b"],
    ["bad", "a/missing/dir"],
    ["leaf", "a/new.txt"],
  ] as const) {
    const path = guest.resolve(root, name, false);
    if (typeof path === "number") throw new FilesystemError(path);
    expect(guest.symlink(path, target)).toBe(0);
  }
  const before = await page.lookup("/a");
  await expectErrno(() => page.mkdirp("/bad/explicit"), 44);
  await page.drain();
  expect(await page.lookup("/a")).toEqual(before);
  expect(await page.lookup("/a/missing")).toBeUndefined();
  expect(await page.lookup("/bad")).toMatchObject({ kind: "symlink", target: "a/missing/dir" });
  expect(new TextDecoder().decode(await page.readFile("/a/b/note.txt"))).toBe("ordinary text");
  await page.writeFile("/link/explicit/child.txt", "page text");
  await page.writeFile("/leaf", "leaf text");
  expect(new TextDecoder().decode(await page.readFile("/a/b/explicit/child.txt"))).toBe(
    "page text",
  );
  expect(new TextDecoder().decode(await page.readFile("/a/new.txt"))).toBe("leaf text");
  expect(await page.lookup("/link")).toMatchObject({ kind: "symlink", target: "a/b" });
  expect(new TextDecoder().decode(await page.readFile("/a/b/note.txt"))).toBe("ordinary text");
}, 10000);
