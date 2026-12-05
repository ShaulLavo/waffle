import { expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const encode = (text: string) => new TextEncoder().encode(text);
const marker = encode("waffle program: fixture /usr/bin/x\n");

function filesystem() {
  return new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
}

test("conditional remove only deletes a regular file with matching bytes", async () => {
  const page = filesystem();
  try {
    await page.writeFile("/file", marker);
    expect(await page.remove("/file", { ifContent: encode("other") })).toBe(false);
    expect(await page.remove("/file", { ifContent: marker.subarray(0, 8) })).toBe(false);
    expect(await page.remove("/missing", { ifContent: marker })).toBe(false);
    expect(await page.readFile("/file")).toEqual(marker);
    expect(await page.remove("/file", { ifContent: marker })).toBe(true);
    expect(await page.readFile("/file")).toBeUndefined();
  } finally {
    await page.dispose();
  }
});

test("a guest write before conditional remove prevents removal", async () => {
  const page = filesystem();
  try {
    await page.writeFile("/file", marker);
    const guest = new VfsRuntimeClient(page.fork());
    try {
      const path = guest.resolve(guest.preopen("/"), "file");
      if (typeof path === "number" || path.node === undefined) throw new Error("file not found");
      guest.retain(path.node);
      expect(guest.write(path.node, [encode("WAFFLE")], 0)).toBe(6);
      expect(await page.remove("/file", { ifContent: marker })).toBe(false);
      expect(await page.readText("/file")).toStartWith("WAFFLE");
    } finally {
      guest.dispose();
    }
  } finally {
    await page.dispose();
  }
});

test("conditional remove does not remove directories or symlinks", async () => {
  const page = filesystem();
  try {
    await page.writeFile("/file", marker);
    await page.mkdirp("/dir/child");
    const guest = new VfsRuntimeClient(page.fork());
    try {
      const link = guest.resolve(guest.preopen("/"), "link", false);
      if (typeof link === "number") throw new Error("link resolution failed");
      expect(guest.symlink(link, "file")).toBe(0);
    } finally {
      guest.dispose();
    }
    expect(await page.remove("/dir", { ifContent: marker })).toBe(false);
    expect(await page.remove("/link", { ifContent: marker })).toBe(false);
    expect(await page.lookup("/dir/child")).toMatchObject({ kind: "dir" });
    expect(await page.lookup("/link")).toMatchObject({ kind: "symlink" });
  } finally {
    await page.dispose();
  }
});

test("the page API owns expected bytes and rejects an invalid condition", async () => {
  const page = filesystem();
  try {
    await page.writeFile("/marker", marker);
    const expected = new Uint8Array(marker);
    const removal = page.remove("/marker", { ifContent: expected });
    expected.fill(0);
    expect(await removal).toBe(true);
    await page.writeFile("/marker", marker);
    const invalid = { ifContent: "text" } as unknown as { ifContent: Uint8Array };
    await expect(page.remove("/marker", invalid)).rejects.toBeInstanceOf(TypeError);
    expect(await page.lookup("/marker")).toMatchObject({ kind: "file" });
  } finally {
    await page.dispose();
  }
});
