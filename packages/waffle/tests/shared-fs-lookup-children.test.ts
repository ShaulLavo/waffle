import { expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem, type Entry, type EntryMetadata } from "../browser/shared-fs.js";
import type { WorkerSource } from "../browser/worker/source.js";
import { decodePathBytes } from "../core/path-bytes.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import { VfsEngine } from "../vfs/engine.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { NAME_MAX, PATH_MAX } from "../vfs/types.js";
import { lookupPath } from "../vfs/worker/path-metadata.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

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

/** Create a symlink as a guest and return its raw stat. */
function guestSymlink(guest: VfsRuntimeClient, dir: string, name: string, target: string) {
  symlink(guest, dir, name, target);
  const link = guest.resolve(guest.preopen(dir), name, false);
  if (typeof link === "number" || link.node === undefined) throw new Error("Missing link");
  return guest.stat(link.node);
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

const RAW_FF = decodePathBytes(Uint8Array.of(0xff));

test("startup mounts preserve byte paths alongside string paths", async () => {
  const encoder = new TextEncoder();
  const rawPath = `/mnt/a${RAW_FF}`;
  const page = new SharedFilesystem({
    storage: "memory",
    worker: workerUrl,
    mounts: [
      { at: "/", type: "tmpfs", rootMode: 0o755 },
      {
        at: Uint8Array.of(...encoder.encode("/mnt/a"), 0xff),
        type: "tmpfs",
        rootMode: 0o755,
        createMountPoint: true,
      },
      { at: encoder.encode("/mnt/café"), type: "tmpfs", rootMode: 0o755, createMountPoint: true },
      { at: "/mnt/a�", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
    ],
  });
  try {
    await page.ready();
    const paths = [rawPath, "/mnt/café", "/mnt/a�"];
    for (const [index, path] of paths.entries()) {
      await page.writeFile(`${path}/marker`, encoder.encode(String(index)));
    }
    for (const [index, path] of paths.entries()) {
      expect(await page.readText(`${path}/marker`)).toBe(String(index));
    }
    expect(page.mounts.list().map(({ at }) => decodePathBytes(at))).toEqual(["/"].concat(paths));
  } finally {
    await page.dispose();
  }
});

test.each([
  ["a leading BOM", "link", "\uFEFFlink"],
  ["invalid UTF-8", "\uFFFD", RAW_FF],
])("names that differ only by %s list and look up separately", async (_, plain, other) => {
  const page = filesystem();
  try {
    await page.mkdirp("/dir");
    const guest = new VfsRuntimeClient(page.fork());
    const raw = new Map<string, ReturnType<VfsRuntimeClient["stat"]>>();
    try {
      for (const name of [plain, other]) {
        raw.set(name, guestSymlink(guest, "/dir", name, `${name}-target`));
      }
    } finally {
      guest.dispose();
    }
    const dir = await lookupDirectory(page, "/dir");
    expect(Array.from(dir.children.keys()).toSorted()).toEqual([plain, other].toSorted());
    for (const [name, stat] of raw) {
      const expected: EntryMetadata = {
        kind: "symlink",
        target: `${name}-target`,
        ino: stat.ino,
        mtime: Number(stat.mtime / 1_000_000n),
        ctime: Number(stat.ctime / 1_000_000n),
      };
      expect(dir.children.get(name)).toEqual(expected);
      expect<Entry | undefined>(await page.lookup(`/dir/${name}`)).toEqual(expected);
      expect(await page.stat(`/dir/${name}`, { follow: false })).toMatchObject({
        kind: "symlink",
        ino: stat.ino,
        target: `${name}-target`,
      });
      expect(await page.resolvePath(`/dir/${name}`)).toEqual({
        path: `/dir/${name}`,
        kind: "symlink",
        target: `${name}-target`,
      });
    }
    expect(raw.get(plain)!.ino).not.toBe(raw.get(other)!.ino);
    expect(await page.remove("/dir")).toBe(true);
    expect(await page.lookup("/dir")).toBeUndefined();
  } finally {
    await page.dispose();
  }
});

test("names the page writes round-trip through listing, lookup, rename and remove", async () => {
  const page = filesystem();
  const names = ["plain", "\uFEFFplain", "\uFFFD", RAW_FF, `${RAW_FF}\uDCFE-mixed`];
  try {
    for (const [index, name] of names.entries()) await page.writeFile(`/round/${name}`, `${index}`);
    expect((await page.listFiles("/round")).toSorted()).toEqual(
      names.map((name) => `/round/${name}`).toSorted(),
    );
    const dir = await lookupDirectory(page, "/round");
    expect(Array.from(dir.children.keys()).toSorted()).toEqual(names.toSorted());
    for (const [index, name] of names.entries()) {
      expect(await page.readText(`/round/${name}`)).toBe(`${index}`);
      expect(dir.children.get(name)).toEqual(await page.lookup(`/round/${name}`));
    }
    await page.move(`/round/${RAW_FF}`, `/moved/${RAW_FF}`);
    expect(await page.listFiles("/moved")).toEqual([`/moved/${RAW_FF}`]);
    expect(await page.readText(`/moved/${RAW_FF}`)).toBe("3");
    expect(await page.readText("/round/\uFFFD")).toBe("2");
    expect(await page.remove("/round/\uFEFFplain")).toBe(true);
    expect(await page.readText("/round/plain")).toBe("0");
    expect(await page.remove("/round")).toBe(true);
    expect(await page.listFiles("/round")).toEqual([]);
  } finally {
    await page.dispose();
  }
});

test("ordinary UTF-8 names list unchanged", async () => {
  const page = filesystem();
  const names = ["ascii", "café", "日本語", "emoji-😀", "\uFFFDliteral"];
  try {
    for (const name of names) await page.writeFile(`/plain/${name}`, name);
    const dir = await lookupDirectory(page, "/plain");
    expect(Array.from(dir.children.keys()).toSorted()).toEqual(names.toSorted());
    expect((await page.listFiles("/plain")).toSorted()).toEqual(
      names.map((name) => `/plain/${name}`).toSorted(),
    );
  } finally {
    await page.dispose();
  }
});

test.each([
  ["an escape pair that spells é", "\uDCC3\uDCA9"],
  ["an escape for an ASCII byte", "\uDC41"],
  ["an unpaired high surrogate", "\uD800"],
])("a page path with %s is refused before any change", async (_, name) => {
  const page = filesystem();
  try {
    await page.mkdirp("/refused");
    const failure = await page.writeFile(`/refused/${name}`, "x").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isVfsErrnoError(failure) && failure.errno).toBe(Errno.EINVAL);
    expect(await page.listFiles("/refused")).toEqual([]);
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
