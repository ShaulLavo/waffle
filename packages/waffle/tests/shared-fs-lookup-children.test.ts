import { expect, spyOn, test } from "bun:test";
import { SharedFilesystem, type Entry, type EntryMetadata } from "../browser/shared-fs.js";
import type { WorkerSource } from "../browser/worker/source.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { NAME_MAX, PATH_MAX } from "../vfs/types.js";

const workerUrl = new URL("../browser/fs-worker.ts", import.meta.url);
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
  const page = filesystem();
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
    await Bun.sleep(5);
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
])("a directory listing uses the original bytes for a name with %s", async (_, name, key) => {
  const page = filesystem();
  try {
    await page.mkdirp("/dir");
    const guest = new VfsRuntimeClient(page.fork());
    let direct: ReturnType<VfsRuntimeClient["stat"]>;
    try {
      symlink(guest, "/dir", key, "decoy");
      symlink(guest, "/dir", name, "target");
      const link = guest.resolve(guest.preopen("/dir"), name, false);
      if (typeof link === "number" || link.node === undefined) throw new Error("Missing link");
      direct = guest.stat(link.node);
    } finally {
      guest.dispose();
    }
    expect(direct.kind).toBe("symlink");
    const dir = await lookupDirectory(page, "/dir");
    expect(Array.from(dir.children.keys())).toEqual([key]);
    expect(dir.children.get(key)).toEqual({
      kind: "symlink",
      target: "target",
      ino: direct.ino,
      mtime: Number(direct.mtime / 1_000_000n),
      ctime: Number(direct.ctime / 1_000_000n),
    });
  } finally {
    await page.dispose();
  }
});

test("a directory listing survives renaming the directory after enumeration", async () => {
  const page = filesystem(new URL("./fixtures/shared-fs-lookup-race-worker.ts", import.meta.url));
  try {
    await page.mkdirp("/rename");
    await page.writeFile("/rename/file", text);
    const dir = await lookupDirectory(page, "/rename");
    expect(await page.lookup("/rename")).toMatchObject({ kind: "file" });
    const moved = await page.lookup("/moved/file");
    expect(moved).toMatchObject({ kind: "file" });
    expect(dir.children.get("file")).toEqual(moved);
  } finally {
    await page.dispose();
  }
});

test("a child removed after enumeration is left out of the listing", async () => {
  const page = filesystem(new URL("./fixtures/shared-fs-lookup-race-worker.ts", import.meta.url));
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
