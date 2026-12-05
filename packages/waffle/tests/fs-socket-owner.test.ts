import { expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { revokeVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

function filesystem() {
  return new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
}

test("directory leases release idempotently before owner disposal", async () => {
  const page = filesystem();
  try {
    for (let count = 0; count < 32; count++) {
      const lease = await page.directoryHandle("/");
      lease.release();
      lease.release();
    }
    const lease = await page.directoryHandle("/");
    lease.release();
  } finally {
    await page.dispose();
  }
});

test("owner attaches an independently retained scope and rejects foreign identities", async () => {
  const page = filesystem();
  const foreign = filesystem();
  const identity = page.createIdentity();
  const guest = new VfsRuntimeClient(page.connect(identity));
  let scope: Awaited<ReturnType<SharedFilesystem["attachSocketScope"]>> | undefined;
  try {
    await page.mkdirp("/scope");
    const root = guest.preopen("/");
    const resolved = guest.resolve(root, "scope");
    if (typeof resolved === "number" || resolved.node === undefined) throw Error("resolve failed");
    guest.retain(resolved.node);
    const directory = await page.directoryHandle("/scope");
    scope = await page.attachSocketScope(identity, directory.handle);
    directory.release();
    const value = await scope.client.asyncCall("bindSocketPath", [scope.root, "/listener", 1]);
    if (typeof value !== "object" || value === null || !("binding" in value))
      throw Error("bind failed");
    guest.dispose();
    expect(await scope.client.asyncCall("unbindSocket", [value.binding, "listener", 1, true])).toBe(
      0,
    );
    expect(await page.lookup("/scope/listener")).toBeUndefined();
    const otherLease = await foreign.directoryHandle("/");
    try {
      await expect(
        page.attachSocketScope(foreign.createIdentity(), otherLease.handle),
      ).rejects.toMatchObject({ errno: 76 });
    } finally {
      otherLease.release();
    }
  } finally {
    guest.dispose();
    scope?.client.dispose();
    await page.dispose();
    await foreign.dispose();
  }
});

test("public scope attachment preserves ECANCELED for a revoked guest holding a root", async () => {
  const page = filesystem();
  const identity = page.createIdentity();
  const guest = new VfsRuntimeClient(page.connect(identity));
  try {
    guest.preopen("/");
    const directory = await page.directoryHandle("/");
    try {
      revokeVfsIdentity(identity);
      await expect(page.attachSocketScope(identity, directory.handle)).rejects.toMatchObject({
        errno: 11,
      });
    } finally {
      directory.release();
    }
  } finally {
    guest.dispose();
    await page.dispose();
  }
});
