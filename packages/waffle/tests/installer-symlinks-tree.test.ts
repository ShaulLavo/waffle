import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { TestVfs } from "./vfs-test-fs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const instances: TestVfs[] = [];
afterEach(() => {
  for (const fs of instances.splice(0)) fs.close();
});
function createFs(): TestVfs {
  const fs = new TestVfs();
  instances.push(fs);
  return fs;
}

function at(fs: TestVfs, path: string, follow = false) {
  const found = fs.resolveAbsolute(path, follow);
  if (typeof found === "number") throw new Error(`resolve errno ${found}`);
  return found;
}
function handle(fs: TestVfs, path: string) {
  const node = at(fs, path).node;
  if (node === undefined) throw new Error(`missing inode ${path}`);
  return node;
}
function link(fs: TestVfs, name: string, target: string) {
  expect(fs.symlink(at(fs, name), target)).toBe(0);
}

test("actual tree links preserve target spelling and editor inode identity", () => {
  const fs = createFs();
  fs.writeFile("/packages/member/file", "before");
  fs.mkdirp("/node_modules");
  link(fs, "/node_modules/member", "../packages//member");
  const original = at(fs, "/packages/member/file");
  expect(fs.stat(handle(fs, "/node_modules/member/file")).ino).toBe(fs.stat(original.node!).ino);
  expect(fs.readlink(handle(fs, "/node_modules/member"))).toBe("../packages//member");
  fs.writeFile("/node_modules/member/file", "after");
  expect(new TextDecoder().decode(fs.readFile("/packages/member/file"))).toBe("after");
  expect(fs.stat(handle(fs, "/node_modules/member")).kind).toBe("symlink");
});

test("actual tree capability stacks expand links before handling dotdot", () => {
  const fs = createFs();
  fs.writeFile("/sandbox/a/inner/file", "yes");
  fs.writeFile("/sandbox/a/peer", "peer");
  fs.writeFile("/other/private", "secret");
  link(fs, "/sandbox/link", "a/inner");
  link(fs, "/sandbox/out", "../other");
  const root = fs.preopen("/sandbox");
  const throughLink = fs.resolve(root, "link/../peer", true);
  const direct = fs.resolve(root, "a/peer", true);
  if (
    typeof throughLink === "number" ||
    typeof direct === "number" ||
    throughLink.node === undefined ||
    direct.node === undefined
  )
    throw new Error("missing peer");
  expect(fs.stat(throughLink.node).ino).toBe(fs.stat(direct.node).ino);
  expect(fs.resolve(root, "out/private", true)).toBe(63);
  expect(fs.resolve(root, "missing/../a", true)).toBe(44);
  expect(fs.resolve(root, "a/peer/..", true)).toBe(54);
});

test("actual tree retains dangling and cyclic targets and enforces trailing directory", () => {
  const fs = createFs();
  fs.writeFile("/file", "bytes");
  link(fs, "/dangling", "missing");
  link(fs, "/a", "b");
  link(fs, "/b", "a");
  link(fs, "/file-link", "file");
  expect(at(fs, "/dangling", true).node).toBeUndefined();
  expect(fs.resolve(fs.preopen("/"), "a", true)).toBe(32);
  expect(fs.resolve(fs.preopen("/"), "file-link/", false)).toBe(54);
  fs.writeFile("/dangling", "created");
  expect(new TextDecoder().decode(fs.readFile("/missing"))).toBe("created");
  expect(fs.readlink(handle(fs, "/dangling"))).toBe("missing");
});

test("host writes reject directories and trailing slashes without creating empty entries", () => {
  const fs = createFs();
  fs.mkdirp("/directory");
  expect(() => fs.writeFile("/", "bad")).toThrow();
  expect(() => fs.writeFile("/directory/.", "bad")).toThrow();
  expect(() => fs.writeFile("/missing/", "bad")).toThrow();
  expect(fs.readdir(fs.preopen("/")).some((entry) => entry.name === "")).toBe(false);
  expect(fs.lookup("/missing")).toBeUndefined();
  fs.writeFile("relative/file", "ok");
  expect(new TextDecoder().decode(fs.readFile("/relative/file"))).toBe("ok");
});

test("tree retains actual parent identity after ordinary and symlink traversal", () => {
  const fs = createFs();
  fs.mkdirp("/parent/child");
  link(fs, "/alias", "parent/child");
  const parent = fs.stat(handle(fs, "/parent"));
  const direct = fs.preopen("/parent/child");
  expect(fs.stat(handle(fs, "/parent/child/..")).ino).toBe(parent.ino);
  expect(fs.stat(handle(fs, "/alias/.")).ino).toBe(fs.stat(direct).ino);
  expect(fs.stat(handle(fs, "/alias/..")).ino).toBe(parent.ino);
});
