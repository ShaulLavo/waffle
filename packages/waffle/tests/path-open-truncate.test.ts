import { expect, spyOn, test } from "bun:test";
import { RIGHT_FD_READ } from "../core/rights.js";
import { TestVfs as MemFS } from "./vfs-test-fs.js";
import { createPathOpenHost } from "./fixtures/wasi-path-open-host.js";

const O_CREAT = 1;
const O_EXCL = 4;
const O_TRUNC = 8;
const ROOT = 3;
const EISDIR = 31;
const ELOOP = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fixture() {
  const fs = new MemFS();
  const host = createPathOpenHost(fs);
  const open = (name: string, oflags: number) => host.openRaw(ROOT, name, { oflags });
  const size = (name: string) => fs.readFile(`/${name}`)?.length;
  return { fs, host, open, size };
}

type Fixture = ReturnType<typeof fixture>;
type Mutation = "create" | "resize" | "retain";

/**
 * Runs `step` once, around the first filesystem call this open makes that can change or pin a
 * file: before it with `when: "before"`, after it otherwise.
 */
function interleave(f: Fixture, when: "before" | "after", step: () => void) {
  let ran = false;
  const once = () => {
    if (ran) return;
    ran = true;
    step();
  };
  for (const name of ["create", "resize", "retain"] as const satisfies readonly Mutation[]) {
    const original = (f.fs[name] as (...args: unknown[]) => unknown).bind(f.fs);
    spyOn(f.fs, name).mockImplementation(((...args: unknown[]) => {
      if (when === "before") once();
      const result = original(...args);
      if (when === "after") once();
      return result;
    }) as never);
  }
}

/** Moves `/race.txt` to `/aside.txt` and puts a new file with `content` at `/race.txt`. */
function replaceRaceFile(f: Fixture, content: string) {
  const from = f.fs.resolveAbsolute("/race.txt", false);
  const to = f.fs.resolveAbsolute("/aside.txt", false);
  expect(f.fs.rename(from, to)).toBe(0);
  f.fs.writeFile("/race.txt", content);
}

/** Writes through the descriptor's own open file. */
function writeThrough(f: Fixture, fd: number, text: string) {
  const resource = f.host.wasi.descriptors.get(fd)!.resource as { handle: number };
  expect(f.fs.write(resource.handle, [encoder.encode(text)], 0)).toBe(text.length);
}

const text = (f: Fixture, path: string) => decoder.decode(f.fs.readFile(path));

test("a creating open truncates and returns the same inode when the name is replaced", () => {
  const f = fixture();
  f.fs.writeFile("/race.txt", "first file");
  // The name moves to another inode right after the open's first filesystem step.
  interleave(f, "after", () => replaceRaceFile(f, "second file"));
  const { errno, fd } = f.open("race.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  writeThrough(f, fd, "mine");
  // The truncated inode and the descriptor's inode are one: the first file, now moved aside.
  expect(text(f, "/aside.txt")).toBe("mine");
  expect(text(f, "/race.txt")).toBe("second file");
  expect(f.host.close(fd)).toBe(0);
});

test("a creating open whose existing file is removed after lookup creates a new one", () => {
  const f = fixture();
  f.fs.writeFile("/race.txt", "gone");
  interleave(f, "before", () => expect(f.fs.remove("/race.txt")).toBe(true));
  const { errno, fd } = f.open("race.txt", O_CREAT);
  expect(errno).toBe(0);
  writeThrough(f, fd, "new");
  expect(text(f, "/race.txt")).toBe("new");
  expect(f.host.close(fd)).toBe(0);
});

test("a creating open without follow refuses a link that appears after lookup", () => {
  const f = fixture();
  interleave(f, "before", () =>
    expect(f.fs.symlink(f.fs.resolveAbsolute("/race.txt", false), "target.txt")).toBe(0),
  );
  expect(f.host.openRaw(ROOT, "race.txt", { dirflags: 0, oflags: O_CREAT }).errno).toBe(ELOOP);
  expect(f.fs.readFile("/target.txt")).toBeUndefined();
});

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
  const { errno, fd } = f.open("old.txt", O_CREAT | O_TRUNC);
  expect(errno).toBe(0);
  expect(f.size("old.txt")).toBe(0);
  expect(f.host.close(fd)).toBe(0);
  f.fs.writeFile("/plain.txt", "existing");
  const plain = f.open("plain.txt", O_TRUNC);
  expect(plain.errno).toBe(0);
  expect(f.size("plain.txt")).toBe(0);
  expect(f.host.close(plain.fd)).toBe(0);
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

test("read-only O_CREAT racing with directory creation fails with EISDIR instead of opening a directory as a file", () => {
  const f = fixture();
  const create = f.fs.create.bind(f.fs);
  spyOn(f.fs, "create").mockImplementationOnce((...args) => {
    f.fs.mkdirp("/raced-dir");
    return create(...args);
  });
  const opened = f.host.openRaw(ROOT, "raced-dir", {
    oflags: O_CREAT,
    base: RIGHT_FD_READ,
    inheriting: 0n,
  });
  expect(opened.errno).toBe(EISDIR);
  expect(opened.fd).toBe(-1);
});

test("read-only O_CREAT racing with file-to-directory replacement fails with EISDIR", () => {
  const f = fixture();
  f.fs.writeFile("/raced-dir", "old");
  const create = f.fs.create.bind(f.fs);
  spyOn(f.fs, "create").mockImplementationOnce((...args) => {
    expect(f.fs.remove("/raced-dir")).toBe(true);
    f.fs.mkdirp("/raced-dir");
    return create(...args);
  });
  const opened = f.host.openRaw(ROOT, "raced-dir", {
    oflags: O_CREAT,
    base: RIGHT_FD_READ,
    inheriting: 0n,
  });
  expect(opened.errno).toBe(EISDIR);
  expect(opened.fd).toBe(-1);
});
