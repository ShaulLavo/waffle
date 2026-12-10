import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { createTestFilesystem } from "../testing/filesystem.js";
import { Errno } from "../vfs/errno.js";
import { connectRuntimeView } from "../vfs/public/view.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerMountConfig } from "../vfs/worker/protocol.js";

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

test("a failed root reply releases the mount reference before rejecting", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    const mount = await fs.mounts.mount({ at: "/ref-leak", type: "tmpfs", createMountPoint: true });
    const error = await fs.root("/ref-leak").catch((reason: unknown) => reason);
    expect(error).toMatchObject({ errno: Errno.EIO });
    await fs.mounts.unmount(mount.id);
    expect(fs.mounts.list().some(({ id }) => id === mount.id)).toBe(false);
  } finally {
    await fs.dispose();
  }
});

test("a large mount table reaches the page in bounded replies", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.mkdirp("/source");
    const source = await fs.root("/source");
    const base = `/${"d".repeat(255)}`.repeat(14);
    await fs.mkdirp(base);
    const mounts: string[] = [];
    for (let i = 0; i < 74; i++) {
      const at = `${base}/mount-${i}`;
      await fs.mkdirp(at);
      mounts.push((await fs.mounts.bind(source, at, { readOnly: false })).id);
    }
    expect(
      fs.mounts
        .list()
        .filter(({ type }) => type === "bind")
        .map(({ id }) => id),
    ).toEqual(mounts);
    await fs.mkdirp("/fail-ack");
    const error = await fs.mounts
      .bind(source, "/fail-ack", { readOnly: false })
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ errno: Errno.EIO });
    const binds = fs.mounts.list().filter(({ type }) => type === "bind");
    expect(binds).toHaveLength(mounts.length + 1);
    expect(new TextDecoder().decode(binds.at(-1)?.at)).toBe("/fail-ack");
    await source.close();
  } finally {
    await fs.dispose();
  }
});

test("a paged startup mount table retains the selected root backend", async () => {
  const base = `/${"d".repeat(255)}`.repeat(14);
  const paths = Array.from({ length: 74 }, (_, index) => `${base}/mount-${index}`);
  const root: KernelWorkerMountConfig[] = [
    { at: "/", type: "diskfs", workspace: "startup", backend: "indexeddb" },
  ];
  const mounts = root.concat(paths.map((at) => ({ at, type: "tmpfs", createMountPoint: true })));
  const worker = new Worker(fixture, { type: "module" });
  const { client, ready } = VfsWorkerHostClient.create({ mounts }, { worker });
  try {
    expect(await ready).toEqual({ rootBackend: "indexeddb" });
    const decode = new TextDecoder();
    expect(client.mounts.list().map(({ at }) => decode.decode(at))).toEqual(["/"].concat(paths));
  } finally {
    await client.dispose().finally(() => worker.terminate());
  }
});

test("a failed bind acknowledgment refreshes the committed mount table before rejecting", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.mkdirp("/source");
    await fs.mkdirp("/fail-ack");
    await fs.writeFile("/source/present", "visible");
    const source = await fs.root("/source");
    const error = await fs.mounts
      .bind(source, "/fail-ack", { readOnly: false })
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ errno: Errno.EIO });
    expect(await fs.readText("/fail-ack/present")).toBe("visible");
    const mount = fs.mounts.list().find(({ type }) => type === "bind");
    if (!mount) throw new Error("Committed bind missing from page mount table");
    expect(new TextDecoder().decode(mount.at)).toBe("/fail-ack");
    await fs.mounts.unmount(mount.id);
    await source.close();
  } finally {
    await fs.dispose();
  }
});

const workspaceTooLong = {
  errno: Errno.ENAMETOOLONG,
  message: "Workspace ID exceeds 1024 UTF-8 bytes",
};

test.each(
  ["w".repeat(70_000), "w".repeat(140_000), "é".repeat(513)].map(
    (workspace) => [workspace.length, workspace] as const,
  ),
)("mount rejects an oversized %i-character workspace before opening disk", async (_, workspace) => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.ready();
    const mounts = fs.mounts.list();
    const outcome = await fs.mounts
      .mount({
        at: "/wide",
        type: "diskfs",
        workspace,
        createMountPoint: true,
      })
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject(workspaceTooLong);
    expect(fs.mounts.list()).toEqual(mounts);
    expect(await fs.lookup("/wide")).toBeUndefined();
  } finally {
    await fs.dispose();
  }
});

test("startup validates all workspace IDs before opening any disk", async () => {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: fixture,
    mounts: [
      { at: "/", type: "diskfs", workspace: "must-not-open" },
      { at: "/wide", type: "diskfs", workspace: "w".repeat(140_000), createMountPoint: true },
    ],
  });
  try {
    expect(await fs.ready().catch((error: unknown) => error)).toMatchObject(workspaceTooLong);
    expect(fs.state.status).toBe("failed");
  } finally {
    await fs.dispose();
  }
});

test("filesystem.name accepts a 1024-byte workspace and rejects an extra UTF-8 byte", async () => {
  const name = "é".repeat(512);
  const accepted = new SharedFilesystem({ storage: "indexeddb", worker: fixture, name });
  try {
    await accepted.ready();
    expect(accepted.mounts.list()[0]?.volume).toBe(`diskfs:${name}`);
  } finally {
    await accepted.dispose();
  }
  const rejected = new SharedFilesystem({
    storage: "indexeddb",
    worker: fixture,
    name: `${name}!`,
  });
  try {
    expect(await rejected.ready().catch((error: unknown) => error)).toMatchObject(workspaceTooLong);
    expect(rejected.state.status).toBe("failed");
  } finally {
    await rejected.dispose();
  }
});

test("failed socket bind reply removes the socket from its renamed parent", async () => {
  const worker = new Worker(fixture, { type: "module" });
  const { client, ready } = VfsWorkerHostClient.create(
    { mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }] },
    { worker },
  );
  try {
    await ready;
    await client.mkdir("/before");
    const error = await client.bindSocketPath("/before/sock").catch((reason: unknown) => reason);
    expect(error).toMatchObject({ errno: Errno.EIO });
    expect(await client.lookup("/after")).toMatchObject({ kind: "dir", children: new Map() });
    expect(await client.lookup("/after/sock")).toBeUndefined();
    const mount = await client.mounts.mount({
      at: "/plain",
      type: "tmpfs",
      createMountPoint: true,
    });
    const ino = await client.bindSocketPath("/plain/live");
    expect(await client.lookup("/plain/live")).toMatchObject({ kind: "socket", ino });
    await client.mounts.unmount(mount.id);
  } finally {
    await client.dispose().finally(() => worker.terminate());
  }
});

test("a host symlink onto a name ending in a slash answers as Linux's filename_create", async () => {
  const worker = new Worker(fixture, { type: "module" });
  const { client, ready } = VfsWorkerHostClient.create(
    { mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }] },
    { worker },
  );
  try {
    await ready;
    await client.writeFile("/file", new TextEncoder().encode("x"));
    await client.mkdir("/dir");
    await client.symlink("nowhere", "/dangling");
    // An existing entry, followed or not, is EEXIST; a missing one is ENOENT and stays missing.
    for (const name of ["/file/", "/dir/", "/dangling/", "/file//"]) {
      const error = await client.symlink("target", name).catch((reason: unknown) => reason);
      expect([name, error]).toMatchObject([name, { errno: Errno.EEXIST }]);
    }
    const missing = await client.symlink("target", "/new/").catch((reason: unknown) => reason);
    expect(missing).toMatchObject({ errno: Errno.ENOENT });
    expect(await client.lookup("/new")).toBeUndefined();
    expect(
      await client.symlink("target", "/file/x/").catch((reason: unknown) => reason),
    ).toMatchObject({ errno: Errno.ENOTDIR });
  } finally {
    await client.dispose().finally(() => worker.terminate());
  }
});

test("a refused view request whose refusal reply is lost still settles the handshake", async () => {
  const worker = new Worker(fixture, { type: "module" });
  const mounts: KernelWorkerMountConfig[] = [
    { at: "/", type: "diskfs", workspace: "w".repeat(2048), backend: "indexeddb" },
  ];
  const { client, ready } = VfsWorkerHostClient.create({ mounts }, { worker });
  try {
    expect(await ready.catch((error: unknown) => error)).toMatchObject(workspaceTooLong);
    // The kernel that failed startup refuses the request before any handshake, and the first
    // send of that refusal fails: only its fallback reply reaches the page.
    const port = client.createViewPort({ terminals: [{ id: "fail-first-reply" }] as never });
    const outcome = await Promise.race([
      connectRuntimeView(port).then(
        () => "connected",
        (error: unknown) => error,
      ),
      Bun.sleep(5_000).then(() => "hung"),
    ]);
    expect(outcome).toMatchObject({ errno: Errno.EACCES });
  } finally {
    await client
      .dispose()
      .catch(() => {})
      .finally(() => worker.terminate());
  }
}, 30_000);

test("a failed page acknowledgment leaves a delivered RuntimeView readable", async () => {
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.writeFile("/present", "visible");
    const root = await fs.root("/");
    const view = await connectRuntimeView(
      fs.createViewPort({ filesystem: { root, writable: false } }),
    );
    try {
      await fs.lookup("/");
      expect(fs.state.status).toBe("ready");
      const result = await view.filesystem?.readFile("present");
      expect(new TextDecoder().decode(result?.bytes)).toBe("visible");
    } finally {
      view.disconnect();
      await root.close();
    }
  } finally {
    await fs.dispose();
  }
});

test("kernel init rejects empty mount lists and SharedFilesystem owns default support mounts", async () => {
  const decode = new TextDecoder();

  // Direct kernel init rejects empty mounts with EINVAL and remains usable for a valid init.
  const host = new VfsKernelWorkerHost();
  try {
    const empty = (await host.handleRequest({ id: 1, type: "init", config: { mounts: [] } }))
      .response;
    expect(empty).toMatchObject({ ok: false, errno: Errno.EINVAL });
    const valid = (
      await host.handleRequest({
        id: 2,
        type: "init",
        config: { mounts: [{ at: "/", type: "tmpfs", rootMode: 0o755 }] },
      })
    ).response;
    expect(valid.ok).toBe(true);
  } finally {
    await host.handleRequest({ id: 3, type: "dispose" });
  }

  // SharedFilesystem rejects an explicit empty mounts list rather than silently falling back.
  const emptyFs = new SharedFilesystem({ storage: "memory", mounts: [], worker: fixture });
  try {
    const err = await emptyFs.ready().catch((reason: unknown) => reason);
    expect(err).toMatchObject({ errno: Errno.EINVAL });
    expect(emptyFs.state.status).toBe("failed");
  } finally {
    await emptyFs.dispose();
  }

  // Default SharedFilesystem startup mounts /, /tmp (01777), /run (0755), /proc, /dev.
  const fs = new SharedFilesystem({ storage: "memory", worker: fixture });
  try {
    await fs.ready();
    expect(fs.mounts.list().map(({ at, type }) => ({ at: decode.decode(at), type }))).toEqual([
      { at: "/", type: "tmpfs" },
      { at: "/tmp", type: "tmpfs" },
      { at: "/run", type: "tmpfs" },
      { at: "/proc", type: "procfs" },
      { at: "/dev", type: "devfs" },
    ]);
    expect(((await fs.stat("/tmp"))?.mode ?? 0) & 0o7777).toBe(0o1777);
    expect(((await fs.stat("/run"))?.mode ?? 0) & 0o7777).toBe(0o755);
  } finally {
    await fs.dispose();
  }

  // Isolated test fixture keeps its root-only layout without /proc or /dev support mounts.
  const isolated = await createTestFilesystem();
  try {
    const root = await isolated.root("/");
    try {
      expect(await root.stat("proc").catch((reason: unknown) => reason)).toMatchObject({
        errno: Errno.ENOENT,
      });
      expect(await root.stat("dev").catch((reason: unknown) => reason)).toMatchObject({
        errno: Errno.ENOENT,
      });
    } finally {
      await root.close();
    }
  } finally {
    await isolated.dispose();
  }
});
