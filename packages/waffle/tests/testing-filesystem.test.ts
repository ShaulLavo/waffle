import { expect, setDefaultTimeout, test } from "bun:test";
import { collectGarbage } from "./collect-garbage.ts";
import { RetentionProbe } from "./precise-retainers.ts";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import type { RootedFilesystem } from "@waffle-os/runtime";
import {
  createTestFilesystem,
  type TestFilesystem,
  type TestFilesystemOptions,
} from "@waffle-os/runtime/testing/filesystem";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.ts";
import { SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts";

// Above collectGarbage's 10 s hang cap, so it, not Bun's 5 s default, decides a failure.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const enc = new TextEncoder();
const dec = new TextDecoder();

async function errnoOf(promise: Promise<unknown>): Promise<number | "resolved"> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    expect((error as Error).name).toBe("VfsErrnoError");
    return (error as { errno: number }).errno;
  }
}

async function writeText(root: RootedFilesystem, path: string, text: string): Promise<void> {
  const file = await root.open(path, { access: "write", create: true, truncate: true });
  await file.write(enc.encode(text));
  await file.close();
}

async function names(root: RootedFilesystem, path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const page of root.readdir(path)) {
    for (const entry of page) out.push(dec.decode(entry.name));
  }
  return out.sort();
}

async function withFilesystem(
  options: TestFilesystemOptions,
  run: (fs: TestFilesystem) => Promise<void>,
): Promise<void> {
  const fs = await createTestFilesystem(options);
  try {
    await run(fs);
  } finally {
    await fs.dispose();
  }
}

const ENOENT = 2;
const EEXIST = 17;
const ENOTDIR = 20;
const ENOSPC = 28;
const ENOTEMPTY = 39;
const ELOOP = 40;
const ENOTSUP = 95;
const ESTALE = 116;

for (const storage of ["memory", "disk"] as const) {
  test(`a ${storage} test filesystem runs real rooted semantics and errno codes`, async () => {
    await withFilesystem({ storage }, async (fs) => {
      const top = await fs.root("/");
      await top.mkdir("project/src", { recursive: true });
      await writeText(top, "secret.txt", "outside");
      const project = await fs.root("/project");

      await writeText(project, "src/main.ts", "main");
      expect(dec.decode((await project.readFile("src/main.ts")).bytes)).toBe("main");
      expect(await names(project, ".")).toEqual(["src"]);

      expect(await errnoOf(project.stat("missing"))).toBe(ENOENT);
      expect(await errnoOf(project.readFile("../secret.txt"))).toBe(ENOENT);
      expect(
        await errnoOf(project.open("src", { access: "write", create: true, exclusive: true })),
      ).toBe(EEXIST);
      expect(await errnoOf(project.mkdir("src/main.ts/x"))).toBe(ENOTDIR);
      expect(await errnoOf(project.rmdir("src"))).toBe(ENOTEMPTY);

      await project.symlink("loop-b", "loop-a");
      await project.symlink("loop-a", "loop-b");
      expect(await errnoOf(project.stat("loop-a"))).toBe(ELOOP);

      const stale = (await project.stat("src/main.ts")).version;
      await writeText(project, "src/main.ts", "changed");
      expect(await errnoOf(project.unlink("src/main.ts", { ifVersion: stale }))).toBe(ESTALE);
    });
  });
}

test("disk storage returns durable receipts that reconcile; memory refuses durability", async () => {
  await withFilesystem({ storage: "disk" }, async (fs) => {
    const root = await fs.root("/");
    const stage = await root.stageFile();
    await stage.write(enc.encode("saved"));
    await stage.finish();
    const published = await root.replaceFile("saved.txt", stage, {
      operation: "save-1",
      durability: "durable",
    });
    expect(published.receipt.operation).toBe("save-1");
    expect(await fs.reconcile(root.volume, "save-1")).toEqual({
      status: "committed",
      receipt: published.receipt,
    });
    expect(await fs.reconcile(root.volume, "never-sent")).toEqual({ status: "not-committed" });
    expect((await fs.sync()).some((result) => result.kind === "durable")).toBe(true);
  });

  await withFilesystem({}, async (fs) => {
    const root = await fs.root("/");
    const stage = await root.stageFile();
    await stage.finish();
    const durable = root.replaceFile("f", stage, { operation: "op", durability: "durable" });
    expect(await errnoOf(durable)).toBe(ENOTSUP);
  });
});

test("maxBytes bounds a memory filesystem", async () => {
  await withFilesystem({ storage: "memory", maxBytes: 64 * 1024 }, async (fs) => {
    const root = await fs.root("/");
    const file = await root.open("big", { access: "write", create: true });
    expect(await errnoOf(file.write(new Uint8Array(128 * 1024)))).toBe(ENOSPC);
    await file.close();
  });
});

const EBADF = 9;

for (const storage of ["memory", "disk"] as const) {
  test(`dispose revokes every ${storage} handle and stage it handed out and unpins storage`, async () => {
    const fs = await createTestFilesystem({ storage });
    const root = await fs.root("/");
    await writeText(root, "f", "x");
    await root.mkdir("dir");
    const file = await root.open("f", { access: "readwrite" });
    const duplicate = await file.duplicate();
    const revision = await root.openRevision("f");
    const stage = await root.stageFile();
    await stage.write(enc.encode("staged"));
    const tree = await root.stageTree();
    const listing = root.readdir("/")[Symbol.asyncIterator]();
    await listing.next();
    const watch = root.watch()[Symbol.asyncIterator]();

    const disposing = fs.dispose();
    expect(fs.dispose()).toBe(disposing);
    await disposing;

    const into = new Uint8Array(1);
    expect(await errnoOf(file.read(into, { offset: 0n }))).toBe(EBADF);
    expect(await errnoOf(duplicate.write(into))).toBe(EBADF);
    expect(await errnoOf(revision.read(into, 0n))).toBe(EBADF);
    expect(await errnoOf(stage.write(into))).toBe(EBADF);
    expect(await errnoOf(tree.root.mkdir("x"))).toBe(EBADF);
    expect(await errnoOf(listing.next())).toBe(EBADF);
    expect(await errnoOf(watch.next())).toBe(EBADF);
    expect(await errnoOf(root.stat("."))).toBe(EBADF);
    expect(await errnoOf(root.readdir("/")[Symbol.asyncIterator]().next())).toBe(EBADF);
    expect(await errnoOf(fs.root("/"))).toBe(EBADF);
    expect(await errnoOf(fs.sync())).toBe(EBADF);
  });

  test(`dispose waits for a ${storage} duplicate already in flight and still revokes it`, async () => {
    const fs = await createTestFilesystem({ storage });
    const root = await fs.root("/");
    await writeText(root, "f", "x");
    const file = await root.open("f", { access: "read" });
    const duplicating = file.duplicate();
    const disposing = fs.dispose();

    const duplicate = await duplicating;
    await disposing;
    expect(await errnoOf(duplicate.read(new Uint8Array(1), { offset: 0n }))).toBe(EBADF);
    expect(fs.dispose()).toBe(disposing);
  });

  test(`a ${storage} watch subscribes on its first pull, as in the browser`, async () => {
    await withFilesystem({ storage }, async (fs) => {
      const root = await fs.root("/");
      const watch = root.watch()[Symbol.asyncIterator]();
      await writeText(root, "before-first-pull", "");
      const pulled = watch.next();
      await writeText(root, "after-first-pull", "");

      const seen: string[] = [];
      for (let batch = await pulled; !batch.done; batch = await watch.next()) {
        if (batch.value.kind !== "changes") continue;
        for (const change of batch.value.changes) seen.push(dec.decode(change.path));
        if (seen.includes("after-first-pull")) break;
      }
      await watch.return?.();
      expect(seen).toContain("after-first-pull");
      expect(seen).not.toContain("before-first-pull");
    });
  });

  test(`a closed ${storage} root refuses every later call with EBADF`, async () => {
    await withFilesystem({ storage }, async (fs) => {
      const root = await fs.root("/");
      const other = await fs.root("/");
      await root.close();
      expect(await errnoOf(root.stat("."))).toBe(EBADF);
      expect(await errnoOf(root.stageFile())).toBe(EBADF);
      expect(await errnoOf(root.readdir("/")[Symbol.asyncIterator]().next())).toBe(EBADF);
      expect((await other.stat(".")).kind).toBe("directory");
    });
  });

  test(`a ${storage} filesystem reports the browser runtime's ownership`, async () => {
    await withFilesystem({ storage }, async (fs) => {
      const root = await fs.root("/");
      await root.mkdir("dir");
      // The root belongs to the guest user; the page creates entries as root, as in the browser.
      const top = await root.stat(".");
      const dir = await root.stat("dir");
      expect([top.uid, top.gid, dir.uid, dir.gid]).toEqual([1000, 1000, 0, 0]);
    });
  });
}

/** Run `create`, probing the retention of the kernel host that serves its first request. */
async function withKernelProbe<T>(create: () => Promise<T>): Promise<[T, RetentionProbe]> {
  const handleRequest = VfsKernelWorkerHost.prototype.handleRequest;
  let kernel: RetentionProbe | undefined;
  VfsKernelWorkerHost.prototype.handleRequest = function (this: VfsKernelWorkerHost, request) {
    kernel ??= new RetentionProbe(this);
    return handleRequest.call(this, request);
  };
  try {
    const created = await create();
    return [created, kernel!];
  } finally {
    VfsKernelWorkerHost.prototype.handleRequest = handleRequest;
  }
}

for (const storage of ["memory", "disk"] as const) {
  test(`a disposed ${storage} fixture the caller still holds frees its kernel`, async () => {
    const [fs, kernel] = await withKernelProbe(() => createTestFilesystem({ storage }));
    const root = await fs.root("/");
    const file = await root.open("big", { access: "write", create: true });
    await file.write(new Uint8Array(4 * 1024 * 1024));
    await fs.dispose();

    const freed = await collectGarbage(() => kernel.collected());
    // A kernel still held names its retainer, from a heap snapshot, in the failure.
    const retainer = freed ? undefined : await kernel.preciseRetainerPath();
    expect({ freed, retainer }).toEqual({ freed: true, retainer: undefined });
    // The fixture and its handles stay reachable, and refuse calls as before.
    expect(await errnoOf(root.stat("."))).toBe(EBADF);
    expect(await errnoOf(fs.sync())).toBe(EBADF);
  });
}

test(
  "Node runs the test filesystem through the prepared package export",
  () => {
    const script = `
    import assert from "node:assert/strict";
    import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem";
    const fs = await createTestFilesystem({ storage: "disk" });
    const root = await fs.root("/");
    await root.mkdir("dir");
    await assert.rejects(root.mkdir("dir"), { name: "VfsErrnoError", errno: 17 });
    assert.equal((await root.stat("dir")).kind, "directory");
    await fs.dispose();
  `;
    expect(() =>
      execFileSync("node", ["--input-type=module", "--eval", script], {
        cwd: resolve(import.meta.dir, ".."),
        stdio: "pipe",
        timeout: 60_000,
      }),
    ).not.toThrow();
  },
  testCap(1, 60_000),
);

test("the runtime and kernel Worker bundles never include the test filesystem", async () => {
  const root = resolve(import.meta.dir, "..");
  for (const entry of ["index.ts", "runtime.ts", "browser/fs-worker.ts", "workspaces.ts"]) {
    const result = await Bun.build({
      entrypoints: [join(root, entry)],
      target: "browser",
      format: "esm",
      splitting: true,
      metafile: true,
    });
    expect(result.success).toBe(true);
    const inputs = Object.keys(result.metafile!.inputs);
    expect(inputs.length).toBeGreaterThan(10);
    expect(inputs.filter((path) => path.includes("testing/filesystem"))).toEqual([]);
  }
});
