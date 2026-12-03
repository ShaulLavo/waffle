import { expect, spyOn, test } from "bun:test";
import { SharedFilesystem, type Entry, type EntryMetadata } from "../browser/shared-fs.js";
import type { WorkerSource } from "../browser/worker/source.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { NAME_MAX, PATH_MAX } from "../vfs/types.js";
import { lookupPath } from "../vfs/worker/path-metadata.js";

const workerUrl = new URL("../browser/fs-worker.ts", import.meta.url);
const fixtureWorker = new URL("./fixtures/shared-fs-lookup-race-worker.ts", import.meta.url);
const text = new TextEncoder().encode("one");

function filesystem(worker: WorkerSource = workerUrl): SharedFilesystem {
  return new SharedFilesystem({ storage: "memory", worker });
}

async function lookupDirectory(
  page: SharedFilesystem,
  path: string,
): Promise<Extract<Entry, { kind: "dir" }>> {
  const entry = await page.lookup(path);
  if (entry?.kind !== "dir") throw new Error(`Expected directory at ${path}`);
  return entry;
}

function symlink(guest: VfsRuntimeClient, dir: string, name: string, target: string): void {
  const link = guest.resolve(guest.preopen(dir), name, false);
  if (typeof link === "number") throw new Error(`Link resolution failed: ${link}`);
  expect(guest.symlink(link, target)).toBe(0);
}

test("a directory listing gives each child its own ino, mtime and ctime", async () => {
  const page = filesystem(fixtureWorker);
  try {
    await page.mkdirp("/dir/sub");
    await page.writeFile("/dir/file", text);
    await page.writeFile("/dir/temporary", text);
    const guest = new VfsRuntimeClient(page.fork());
    try {
      symlink(guest, "/dir", "link", "file");
    } finally {
      guest.dispose();
    }
    expect(await page.remove("/dir/temporary")).toBe(true);

    const dir = await lookupDirectory(page, "/dir");
    const file = await page.lookup("/dir/file");
    const sub = await lookupDirectory(page, "/dir/sub");
    const link = await page.lookup("/dir/link");
    if (file?.kind !== "file" || link?.kind !== "symlink") throw new Error("Missing test entry");
    for (const child of [file, sub, link]) {
      expect(child.mtime).toBeLessThan(dir.mtime);
      expect(child.ctime).toBeLessThan(dir.ctime);
    }
    const { children, ...subMetadata } = sub;
    expect(children.size).toBe(0);
    expect(dir.children).toEqual(
      new Map<string, EntryMetadata>([
        ["file", file],
        ["link", link],
        ["sub", subMetadata],
      ]),
    );
    expect(link.target).toBe("file");
  } finally {
    await page.dispose();
  }
});

test.each([
  ["leading BOM", "\uFEFFlink", "link"],
  ["invalid UTF-8", decodePathBytes(Uint8Array.of(0xff)), "\uFFFD"],
])("a listed name with %s keeps its raw entry's metadata", async (_, name, key) => {
  const page = filesystem();
  try {
    await page.mkdirp("/dir");
    const guest = new VfsRuntimeClient(page.fork());
    let rawStat: ReturnType<VfsRuntimeClient["stat"]>;
    try {
      symlink(guest, "/dir", name, "target");
      const link = guest.resolve(guest.preopen("/dir"), name, false);
      if (typeof link === "number" || link.node === undefined) throw new Error("Missing link");
      rawStat = guest.stat(link.node);
    } finally {
      guest.dispose();
    }
    expect(rawStat.kind).toBe("symlink");
    const dir = await lookupDirectory(page, "/dir");
    expect(dir.children.get(key)).toEqual({
      kind: "symlink",
      target: "target",
      ino: rawStat.ino,
      mtime: Number(rawStat.mtime / 1_000_000n),
      ctime: Number(rawStat.ctime / 1_000_000n),
    });
  } finally {
    await page.dispose();
  }
});

test.each(["symlink", "dir"] as const)(
  "lookup keeps the resolved %s when diskfs replaces its path",
  async (kind) => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true });
    const engine = new VfsEngine();
    const mount = await engine.mount({ at: "/", driver });
    const root = await engine.openRoot("/");
    try {
      if (kind === "dir") await root.mkdir("selected/own-child", { recursive: true });
      else await root.symlink("original-target", "selected");
      await root.mkdir("destination/other-child", { recursive: true });
      await root.symlink("destination", "replacement");
      const original = await lookupPath(engine, "/selected");
      expect(original?.kind).toBe(kind);

      const lookup = driver.lookup.bind(driver);
      const decoder = new TextDecoder();
      let armed = true;
      const hook = spyOn(driver, "lookup").mockImplementation(async (...args) => {
        const found = await lookup(...args);
        if (!armed || decoder.decode(args[2]) !== "selected") return found;
        armed = false;
        await root.rename("selected", "saved");
        await root.rename("replacement", "selected");
        return found;
      });
      try {
        expect(await lookupPath(engine, "/selected")).toEqual(original);
        expect(await lookupPath(engine, "/selected")).toMatchObject({
          kind: "symlink",
          target: "destination",
        });
      } finally {
        hook.mockRestore();
      }
    } finally {
      await root.close();
      await engine.unmount(mount.id);
    }
  },
);

test("a directory listing survives renaming the directory after enumeration", async () => {
  const page = filesystem(fixtureWorker);
  try {
    await page.mkdirp("/rename");
    await page.writeFile("/rename/rename-me", text);
    const dir = await lookupDirectory(page, "/rename");
    expect(await page.lookup("/rename")).toMatchObject({ kind: "file" });
    const moved = await page.lookup("/moved/rename-me");
    expect(moved).toMatchObject({ kind: "file" });
    expect(dir.children.get("rename-me")).toEqual(moved);
  } finally {
    await page.dispose();
  }
});

test("a child removed after enumeration is left out of the listing", async () => {
  const page = filesystem(fixtureWorker);
  try {
    await page.mkdirp("/remove");
    await page.writeFile("/remove/gone", text);
    await page.writeFile("/remove/kept", text);
    const dir = await lookupDirectory(page, "/remove");
    expect(await page.lookup("/remove/gone")).toBeUndefined();
    expect(Array.from(dir.children.keys())).toEqual(["kept"]);
    expect(dir.children.get("kept")).toEqual(await page.lookup("/remove/kept"));
  } finally {
    await page.dispose();
  }
});

test("a directory at PATH_MAX still lists a child", async () => {
  const page = filesystem();
  try {
    const path = `/${"a".repeat(NAME_MAX)}`.repeat(PATH_MAX / (NAME_MAX + 1));
    expect(path.length).toBe(PATH_MAX);
    await page.mkdirp(path);
    const guest = new VfsRuntimeClient(page.fork());
    try {
      symlink(guest, path, "child", "target");
    } finally {
      guest.dispose();
    }
    const dir = await lookupDirectory(page, path);
    expect(dir.children.get("child")).toMatchObject({ kind: "symlink", target: "target" });
  } finally {
    await page.dispose();
  }
});

test("a 1,000-entry directory listing makes one worker request", async () => {
  const worker = new Worker(workerUrl, { type: "module" });
  const requests = spyOn(worker, "postMessage");
  const page = filesystem(() => worker);
  try {
    await page.mkdirp("/many");
    for (let index = 0; index < 1_000; index++) {
      await page.writeFile(`/many/file-${index}`, text);
    }
    requests.mockClear();
    const dir = await lookupDirectory(page, "/many");
    expect(dir.children.size).toBe(1_000);
    expect(requests).toHaveBeenCalledTimes(1);
  } finally {
    requests.mockRestore();
    await page.dispose();
  }
});
