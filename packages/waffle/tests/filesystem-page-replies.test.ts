import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { Errno } from "../vfs/errno.js";

const fixture = new URL("./fixtures/filesystem-reply-worker.ts", import.meta.url);
const target = "t".repeat(3_800);
const names = Array.from(
  { length: 600 },
  (_, index) => `entry-${String(index).padStart(3, "0")}-${"n".repeat(230)}`,
);

async function seedLinks(fs: SharedFilesystem, path: string, entries: readonly string[]) {
  await fs.mkdirp(path);
  const root = await fs.root(path);
  try {
    for (const name of entries) await root.symlink(target, name);
  } finally {
    await root.close();
  }
}

test("lookup and listFiles return all entries across bounded worker replies", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await seedLinks(fs, "/wide", names);
    const [lookup, files] = await Promise.all([fs.lookup("/wide"), fs.listFiles("/wide")]);
    if (lookup?.kind !== "dir") throw new Error("Expected a directory");
    expect([...lookup.children.keys()]).toEqual(names);
    for (const child of lookup.children.values()) {
      expect(child).toMatchObject({ kind: "symlink", target });
    }
    expect(files).toEqual(names.map((name) => `/wide/${name}`));
  } finally {
    await fs.dispose();
  }
});

test("a failed final send rejects lookup after receiving earlier pages", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await seedLinks(fs, "/fail-send", names.slice(0, 100));
    const result = await fs.lookup("/fail-send").catch((error: unknown) => error);
    expect(result).toMatchObject({
      errno: Errno.EIO,
      message: "Could not send filesystem worker reply",
    });
    expect(await fs.lookup(`/fail-send/${names[0]}`)).toMatchObject({ kind: "symlink", target });
  } finally {
    await fs.dispose();
  }
});

test("a failed error reply makes the worker failure reject pending requests", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.ready();
    await expect(fs.lookup("/fail-all")).rejects.toThrow("Could not send filesystem worker reply");
    expect(fs.state.status).toBe("failed");
    await expect(fs.lookup("/")).rejects.toThrow("Could not send filesystem worker reply");
  } finally {
    await fs.dispose();
  }
});
