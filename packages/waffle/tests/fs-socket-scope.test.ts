import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { revokeVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import type { BoundScopeSocket } from "../vfs/worker/socket-scopes.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  cleanup.push(() => fs.dispose());
  await fs.mkdirp("/scope/child");
  await fs.mkdirp("/outside");
  await fs.writeFile("/scope/file", "data");
  const identity = fs.createIdentity();
  const guest = new VfsRuntimeClient(fs.connect(identity));
  cleanup.push(() => guest.dispose());
  const root = guest.preopen("/");
  const directory = guest.resolve(root, "scope");
  if (typeof directory === "number" || directory.node === undefined) throw Error("resolve failed");
  guest.retain(directory.node);
  const lease = await fs.directoryHandle("/scope");
  cleanup.push(() => lease.release());
  return { fs, identity, guest, root, lease };
}

async function attach(f: Awaited<ReturnType<typeof fixture>>) {
  const scope = await f.fs.attachSocketScope(f.identity, f.lease.handle);
  cleanup.push(() => scope.client.dispose());
  return scope;
}

type Scope = Awaited<ReturnType<typeof attach>>;
async function bind(scope: Scope, path = "/listener"): Promise<BoundScopeSocket> {
  const result = await scope.client.asyncCall("bindSocketPath", [scope.root, path, 1]);
  if (typeof result !== "object" || result === null || !("binding" in result))
    throw Error(`bind failed: ${JSON.stringify(result)}`);
  return result as BoundScopeSocket;
}
function unbind(scope: Scope, value: BoundScopeSocket, unlink = true) {
  return scope.client.asyncCall("unbindSocket", [value.binding, value.name, 1, unlink]);
}
function resolve(f: Awaited<ReturnType<typeof fixture>>, path: string) {
  const value = f.guest.resolve(f.root, path.slice(1), false);
  if (typeof value === "number") throw Error(`resolve: ${value}`);
  return value;
}
function chmod(f: Awaited<ReturnType<typeof fixture>>, path: string, mode: number) {
  const value = resolve(f, path);
  if (value.node === undefined) throw Error("missing node");
  expect(f.guest.setMode(value.node, mode)).toBe(0);
}

// Settle through `.catch`: Bun's `expect(promise).rejects` drives the promise without pumping
// Worker messages, so a rejection that needs a kernel Worker reply would never arrive.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => Error("expected a rejection"),
    (error: unknown) => error,
  );
}

test("scope admission authenticates identity, live directory membership and revocation", async () => {
  const f = await fixture();
  const foreign = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  cleanup.push(() => foreign.dispose());
  const foreignLease = await foreign.directoryHandle("/");
  foreignLease.release();
  expect(
    await rejection(f.fs.attachSocketScope(foreign.createIdentity(), f.lease.handle)),
  ).toMatchObject({ errno: 76 });
  const outside = await f.fs.directoryHandle("/outside");
  cleanup.push(() => outside.release());
  expect(await rejection(f.fs.attachSocketScope(f.identity, outside.handle))).toMatchObject({
    errno: 76,
  });
  const file = await f.fs.directoryHandle("/scope/file").catch((error: unknown) => error);
  expect(file).toMatchObject({ errno: 54 });
  revokeVfsIdentity(f.identity);
  expect(await rejection(attach(f))).toMatchObject({ errno: 11 });
});

test("admitted scopes share their root, cannot escape, and own their bindings", async () => {
  const f = await fixture();
  const a = await attach(f);
  const b = await attach(f);
  const value = await bind(a);
  expect(b.rootIno).toBe(a.rootIno);
  expect(await b.client.asyncCall("connectSocket", [b.root, "/listener"])).toEqual({
    ino: value.binding.ino,
  });
  expect(await b.client.asyncCall("connectSocket", [b.root, "../outside"])).toEqual({ error: 76 });
  expect(await unbind(b, value)).toBe(8);
  expect(await unbind(a, value)).toBe(0);
});

test("connect walks symlinks and enforces kinds and permissions", async () => {
  const f = await fixture();
  const scope = await attach(f);
  const value = await bind(scope);
  expect(f.guest.symlink(resolve(f, "/scope/link"), "child/../listener")).toBe(0);
  expect(f.guest.symlink(resolve(f, "/scope/escape"), "../outside")).toBe(0);
  expect(await scope.client.asyncCall("connectSocket", [scope.root, "/link"])).toEqual({
    ino: value.binding.ino,
  });
  for (const [path, error] of [
    ["/escape/file", 76],
    ["/file", 14],
    ["/missing", 44],
    ["/file/no", 54],
  ] as const) {
    expect(await scope.client.asyncCall("connectSocket", [scope.root, path])).toEqual({ error });
  }
  chmod(f, "/scope/listener", 0o400);
  expect(await scope.client.asyncCall("connectSocket", [scope.root, "/listener"])).toEqual({
    error: 2,
  });
});

test("unbind keeps a replacement when the socket itself is renamed", async () => {
  const f = await fixture();
  const scope = await attach(f);
  const value = await bind(scope);
  await f.fs.move("/scope/listener", "/scope/renamed");
  const replacement = await bind(scope);
  expect(await unbind(scope, value)).toBe(44);
  expect((await f.fs.lookup("/scope/listener"))?.ino).toBe(replacement.binding.ino);
  expect((await f.fs.lookup("/scope/renamed"))?.ino).toBe(value.binding.ino);
});

test("ancestor rename cleanup uses the original parent and keeps its replacement", async () => {
  const f = await fixture();
  const scope = await attach(f);
  const value = await bind(scope, "/child/listener");
  await f.fs.move("/scope/child", "/scope/moved");
  await f.fs.mkdirp("/scope/child");
  const replacement = await bind(scope, "/child/listener");
  expect(await unbind(scope, value)).toBe(0);
  expect(await f.fs.lookup("/scope/moved/listener")).toBeUndefined();
  expect((await f.fs.lookup("/scope/child/listener"))?.ino).toBe(replacement.binding.ino);
});

test("failed unlink retains the binding for retry; false leaves the socket", async () => {
  const f = await fixture();
  const scope = await attach(f);
  const value = await bind(scope);
  chmod(f, "/scope", 0o500);
  expect(await unbind(scope, value)).toBe(2);
  chmod(f, "/scope", 0o700);
  expect(await unbind(scope, value)).toBe(0);
  const stale = await bind(scope, "/stale");
  expect(await unbind(scope, stale, false)).toBe(0);
  expect((await f.fs.lookup("/scope/stale"))?.kind).toBe("socket");
});

test("guest revocation does not prevent admitted scope cleanup", async () => {
  const f = await fixture();
  const scope = await attach(f);
  const value = await bind(scope);
  revokeVfsIdentity(f.identity);
  expect(await unbind(scope, value)).toBe(0);
  expect(await f.fs.lookup("/scope/listener")).toBeUndefined();
});

test("atomic bind follows intermediate symlinks and rejects occupied or escaping paths", async () => {
  const f = await fixture();
  const scope = await attach(f);
  expect(f.guest.symlink(resolve(f, "/scope/alias"), "child")).toBe(0);
  const value = await bind(scope, "/alias/../listener");
  expect(value.name).toBe("listener");
  expect((await f.fs.lookup("/scope/listener"))?.ino).toBe(value.binding.ino);
  expect(await scope.client.asyncCall("bindSocketPath", [scope.root, "/listener", 1])).toEqual({
    error: 3,
  });
  expect(
    await scope.client.asyncCall("bindSocketPath", [scope.root, "/../outside/socket", 1]),
  ).toEqual({ error: 76 });
  expect(await unbind(scope, value)).toBe(0);
});

test("socket path admission enforces UTF8 path limits", async () => {
  const f = await fixture();
  const scope = await attach(f);
  expect(
    await scope.client.asyncCall("bindSocketPath", [scope.root, "/" + "é".repeat(2048), 1]),
  ).toEqual({ error: 37 });
  expect(await scope.client.asyncCall("bindSocketPath", [scope.root, "/bad\ud800", 1])).toEqual({
    error: 28,
  });
  // Components stay within NAME_MAX (255), so only the 4096-byte path limit is measured.
  const directories = Array.from({ length: 15 }, (_, index) => String(index).padEnd(255, "d"));
  const scopeDirectory = resolve(f, "/scope").node;
  if (scopeDirectory === undefined) throw Error("missing scope");
  for (let depth = 1; depth <= directories.length; depth++) {
    const parent = f.guest.resolve(scopeDirectory, directories.slice(0, depth).join("/"));
    if (typeof parent === "number") throw Error(`resolve: ${parent}`);
    expect(f.guest.create(parent, "directory")).not.toHaveProperty("error");
  }
  const prefix = "/" + directories.join("/") + "/";
  expect(
    await scope.client.asyncCall("bindSocketPath", [
      scope.root,
      "/." + prefix + "s".repeat(254),
      1,
    ]),
  ).toEqual({ error: 37 });
  const path = prefix + "s".repeat(255);
  expect(new TextEncoder().encode(path).length).toBe(4096);
  const value = await bind(scope, path);
  expect(await scope.client.asyncCall("connectSocket", [scope.root, path])).toEqual({
    ino: value.binding.ino,
  });
  expect(await unbind(scope, value)).toBe(0);
});
