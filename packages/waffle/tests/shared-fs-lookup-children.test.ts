import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a directory listing gives each child its own ino, mtime and ctime", async () => {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  try {
    await page.mkdirp("/dir/sub");
    await page.writeFile("/dir/file", new TextEncoder().encode("one"));
    const guest = new VfsRuntimeClient(page.fork());
    try {
      const link = guest.resolve(guest.preopen("/"), "dir/link", false);
      if (typeof link === "number") throw new Error("link resolution failed");
      expect(guest.symlink(link, "file")).toBe(0);
    } finally {
      guest.dispose();
    }
    // Change the directory later, so its times differ from every child's.
    await sleep(5);
    await page.writeFile("/dir/later", new TextEncoder().encode("two"));

    const dir = await page.lookup("/dir");
    if (dir?.kind !== "dir") throw new Error("expected a directory");
    expect([...dir.children.keys()].sort()).toEqual(["file", "later", "link", "sub"]);
    const file = await page.lookup("/dir/file");
    expect(file?.mtime).toBeLessThan(dir.mtime);
    for (const [name, listed] of dir.children) {
      const direct = await page.lookup(`/dir/${name}`);
      if (!direct) throw new Error(`missing /dir/${name}`);
      expect({
        name,
        kind: listed.kind,
        ino: listed.ino,
        mtime: listed.mtime,
        ctime: listed.ctime,
      }).toEqual({
        name,
        kind: direct.kind,
        ino: direct.ino,
        mtime: direct.mtime,
        ctime: direct.ctime,
      });
    }
    const listedLink = dir.children.get("link");
    expect(listedLink?.kind === "symlink" ? listedLink.target : undefined).toBe("file");
  } finally {
    await page.dispose();
  }
});
