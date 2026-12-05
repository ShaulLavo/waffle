import { expect, spyOn, test } from "bun:test";
import { TestVfs as MemFS } from "./vfs-test-fs.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";

const O_CREAT = 1;
const O_EXCL = 4;
const O_TRUNC = 8;
const ROOT = 3;

function fixture() {
  const fs = new MemFS();
  const host = createPathOpenHost(fs);
  const open = (name: string, oflags: number) => host.openRaw(ROOT, name, { oflags });
  const size = (name: string) => fs.readFile(`/${name}`)?.length;
  return { fs, host, open, size };
}

/** Another creator makes the file after this open's lookup and before its create. */
function competingCreator(f: ReturnType<typeof fixture>, content: string) {
  const create = f.fs.create.bind(f.fs);
  let raced = false;
  return spyOn(f.fs, "create").mockImplementation((...args) => {
    if (!raced) {
      raced = true;
      f.fs.writeFile("/raced.txt", content);
    }
    return create(...args);
  });
}

test("O_TRUNC on a file this open created skips the truncate", () => {
  const f = fixture();
  const resize = spyOn(f.fs, "resize");
  const { errno, fd } = f.open("new.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  expect(resize).not.toHaveBeenCalled();
  expect(f.size("new.txt")).toBe(0);
  expect(f.host.close(fd)).toBe(0);
});

test("O_TRUNC still truncates a file that already existed", () => {
  const f = fixture();
  f.fs.writeFile("/old.txt", "existing");
  const resize = spyOn(f.fs, "resize");
  const { errno, fd } = f.open("old.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  expect(resize).toHaveBeenCalledTimes(1);
  expect(f.size("old.txt")).toBe(0);
  expect(f.host.close(fd)).toBe(0);
});

test("O_TRUNC truncates a competing creator's file with data", () => {
  const f = fixture();
  competingCreator(f, "written by the other creator");
  const { errno, fd } = f.open("raced.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  expect(f.size("raced.txt")).toBe(0);
  expect(f.host.close(fd)).toBe(0);
});

test("the open checks a competing creator's file for write access before truncating it", () => {
  const f = fixture();
  const create = f.fs.create.bind(f.fs);
  spyOn(f.fs, "create").mockImplementationOnce((...args) => {
    f.fs.writeFile("/raced.txt", "kept");
    expect(f.fs.setMode(f.fs.lookupHandle("/raced.txt")!, 0o444)).toBe(0);
    return create(...args);
  });
  expect(f.open("raced.txt", O_CREAT | O_TRUNC).errno).toBe(2);
  expect(f.size("raced.txt")).toBe(4);
});

test("a creating open is one nonexclusive create that carries the truncate", () => {
  const f = fixture();
  const create = spyOn(f.fs, "create");
  const { errno, fd } = f.open("once.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]![2]).toBe(false);
  expect(create.mock.calls[0]![3]).toMatchObject({ truncate: true });
  expect(f.host.close(fd)).toBe(0);
});

test("O_EXCL still fails when a competing creator wins", () => {
  const f = fixture();
  competingCreator(f, "");
  expect(f.open("raced.txt", O_CREAT | O_EXCL).errno).toBe(20);
});
