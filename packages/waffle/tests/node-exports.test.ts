import { expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test(
  "Node resolves every documented Node package entry to prepared JavaScript",
  () => {
    const root = resolve(import.meta.dir, "..")
    const metadata = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      name: string
      exports: Record<string, Record<string, string>>
    }
    const entries = Object.entries(metadata.exports)
    // Worker entries are started in a Worker thread (adapter/node-workers.ts), never imported.
    const workerEntries = entries.filter(
      ([key, target]) => key.startsWith("./workers/") && typeof target.node === "string",
    )
    expect(workerEntries.map(([key, target]) => [key, target.node])).toEqual([
      ["./workers/fs", "./dist/adapter/node-fs-worker.js"],
      ["./workers/preview1", "./dist/browser/preview1-worker.js"],
      ["./workers/notification", "./dist/browser/notification-worker.js"],
      ["./workers/process-owner", "./dist/browser/process-owner-worker.js"],
    ])
    for (const [, target] of workerEntries) {
      expect(existsSync(resolve(root, target.node!))).toBe(true)
    }
    const nodeEntries = entries.filter(
      ([key, target]) => typeof target.node === "string" && !key.startsWith("./workers/"),
    )
    const browserOnly = entries
      .filter(([, target]) => target.node === undefined)
      .map(([key]) => key)
    expect(browserOnly).toEqual([
      "./workers/gpu",
      "./testing/page-runner",
      "./testing/page-runner/page",
      "./testing/page-runner/playwright",
      "./testing/interrupt-browser-runner-control",
      "./testing/storage-runner",
    ])
    for (const key of browserOnly) {
      for (const target of Object.values(metadata.exports[key]!)) {
        if (target.startsWith("./")) expect(existsSync(resolve(root, target))).toBe(true)
      }
    }
    const specifiers = nodeEntries.map(([key]) =>
      key === "." ? metadata.name : `${metadata.name}${key.slice(1)}`,
    )
    const script = `
    import assert from "node:assert/strict";
    let allocations=0;
    Object.defineProperty(globalThis,"navigator",{configurable:true,get(){throw Error("Node import read navigator")}});
    globalThis.Worker=new Proxy(function(){},{construct(){allocations++;throw Error("Node import created Worker")}});
    globalThis.SharedArrayBuffer=new Proxy(SharedArrayBuffer,{construct(){allocations++;throw Error("Node import created shared backing")}});
    WebAssembly.Memory=new Proxy(WebAssembly.Memory,{construct(){allocations++;throw Error("Node import created memory")}});
    for (const specifier of ${JSON.stringify(specifiers)}) await import(specifier);
    assert.equal(allocations,0);
  `
    expect(() =>
      execFileSync("node", ["--input-type=module", "--eval", script], { cwd: root, stdio: "pipe" }),
    ).not.toThrow()
    const browserScript = `for (const specifier of ${JSON.stringify(browserOnly.map((key) => (key === "." ? metadata.name : `${metadata.name}${key.slice(1)}`)))}) { try { await import(specifier); throw new Error(\`Node unexpectedly resolved ${"$"}{specifier}\`); } catch (error) { if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; } }`
    expect(() =>
      execFileSync("node", ["--input-type=module", "--eval", browserScript], {
        cwd: root,
        stdio: "pipe",
      }),
    ).not.toThrow()
  },
  testCap(2),
)

test("Node hosts can use the bounded diagnostic drain through its public entry", () => {
  const script = `
    import assert from "node:assert/strict";
    import { DIAGNOSTIC_STALL_TIMEOUT_MS, drainDiagnostic } from "@waffle-os/runtime/adapter/node";
    assert.equal(DIAGNOSTIC_STALL_TIMEOUT_MS, 5000);
    const chunks = [];
    const bytes = new TextEncoder().encode("node diagnostic λ");
    assert.equal(drainDiagnostic(bytes, part => { const chunk = part.slice(0, 2); chunks.push(chunk); return chunk.length; }), undefined);
    assert.deepEqual(chunks.reduce((all, chunk) => all.concat(Array.from(chunk)), []), Array.from(bytes));
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})

test("prepared runtime and Worker imports leave operation recorders and the supervisor lazy", () => {
  const script = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const modules = [];
    registerHooks({
      load(url, context, nextLoad) {
        modules.push(url);
        return nextLoad(url, context);
      },
    });
    await import("@waffle-os/runtime");
    await import("@waffle-os/runtime/adapter/worker");
    assert.ok(modules.some((url) => url.endsWith("/dist/runtime.js")));
    assert.ok(!modules.some((url) => url.includes("/operations/")), modules.join("\\n"));
    assert.ok(!modules.some((url) => url.endsWith("/dist/proc/index.js")), modules.join("\\n"));
    await assert.rejects(import("@waffle-os/runtime/fs/traversal/resolve-observation"), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})

test("Node adapters can read and write tagged process controls through the public helper entry", () => {
  const script = `
    import assert from "node:assert/strict";
    import { controlLoad, controlStore } from "@waffle-os/runtime/adapter/node";
    import { createWorkerProcessTransport, workerProcessState } from "@waffle-os/runtime/adapter/node";
    const state = workerProcessState(createWorkerProcessTransport());
    controlStore(state.signals.requestedSignal, 0, 15);
    assert.equal(controlLoad(state.signals.requestedSignal), 15);
    const standalone = new Int32Array(new SharedArrayBuffer(4));
    controlStore(standalone, 0, 9);
    assert.equal(controlLoad(standalone), 9);
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})

test("Node hosts normalize startup failures through the public process entry", () => {
  const script = `
    import assert from "node:assert/strict";
    import { startFailure, ExecutableFormatError, ProcessError, ProcessErrno } from "@waffle-os/runtime/adapter/node";
    for (const [error, name, code] of [
      [new ExecutableFormatError("bad executable"), "ENOEXEC", 8],
      [new RangeError("allocation failed"), "ENOMEM", 12],
      [new ProcessError(ProcessErrno.AGAIN, "busy"), "EAGAIN", 11],
      [Object.assign(new Error("missing"), { code: "ENOENT" }), "ENOENT", 2],
      [new Error("host failed"), "EIO", 5],
    ]) assert.deepEqual(startFailure(error), { kind: "start-failed", code, error: name, status: null });
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})

test("Node process hosts expose fd_kind against their current descriptor bindings", () => {
  const script = `
    import assert from "node:assert/strict";
    import { DescriptorTable } from "@waffle-os/runtime/adapter/node";
    import { ProcessABI } from "@waffle-os/runtime/adapter/node";
    const descriptors = new DescriptorTable();
    const unused = () => { throw new Error("fd_kind must only consult the descriptor table"); };
    const inaccessible = new Proxy({}, { get: unused });
    const abi = new ProcessABI({
      memory: unused, descriptors, fs: inaccessible, pid: 1,
      processIdentity: { pid: 1, parentPid: 0 },
      service: inaccessible, signals: inaccessible, wait: unused,
    });
    try {
      for (const [expected, kind] of ["other", "pipe", "terminal", "file", "directory"].entries()) {
        const fd = descriptors.open({ kind }, 0n, 0n);
        assert.equal(abi.imports.fd_kind(fd), expected);
        const dup = abi.imports.dup(fd);
        descriptors.close(fd);
        assert.equal(abi.imports.fd_kind(fd), -8);
        assert.equal(abi.imports.fd_kind(dup), expected);
      }
      assert.equal(abi.imports.fd_kind(0x7fffffff), -8);
      assert.equal(abi.imports.fd_kind(-1), -8);
    } finally { descriptors.dispose(); }
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})

for (const [command, entry] of [
  [process.execPath, new URL("../browser/net/module.ts", import.meta.url).href],
  ["node", "@waffle-os/runtime/network"],
] as const) {
  test(`${command} standalone network import has no asset I/O and instances have independent ownership`, () => {
    const script = `
      import assert from "node:assert/strict";
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      let reads = 0, fetches = 0, compiled = 0, instances = 0;
      const read = fs.readFile;
      fs.readFile = (...args) => { if (String(args[0]).endsWith("network.wasm")) reads++; return read(...args); };
      syncBuiltinESMExports();
      ${command === "node" ? "" : 'const { mock } = await import("bun:test"); mock.module("node:fs/promises", () => ({ ...fs }));'}
      globalThis.fetch = () => { fetches++; throw Error("unexpected fetch"); };
      const compile = WebAssembly.compile;
      const Instance = WebAssembly.Instance;
      WebAssembly.compile = (...args) => { compiled++; return compile(...args); };
      WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
      const { loadNetworkModule } = await import(${JSON.stringify(entry)});
      assert.deepEqual([reads, fetches, compiled, instances], [0, 0, 0, 0]);
      const loaded = await loadNetworkModule();
      const first = loaded.create(), second = loaded.create();
      try {
        assert.deepEqual([reads, fetches, compiled, instances], [1, 0, 1, 2]);
        assert.equal(first.call("net_listen", 40, 23456), 23456);
        assert.equal(second.call("net_listen", 40, 23456), 23456);
        first.dispose(); first.dispose();
        assert.throws(() => first.call("net_listen", 40, 23457), /disposed/);
        assert.equal(second.call("net_listen", 40, 23457), 23457);
      } finally { first.dispose(); second.dispose(); }
    `
    expect(() =>
      execFileSync(command, ["--input-type=module", "--eval", script], {
        cwd: resolve(import.meta.dir, ".."),
        stdio: "pipe",
        timeout: CHILD_LIMIT_MS,
      }),
    ).not.toThrow()
  })
}

test("installed workspace entry exports the public workspaces API and error classes", () => {
  const script = `
    import assert from "node:assert/strict";
    import { createWorkspacesApi, UnsupportedFormatError, VfsError } from "@waffle-os/runtime/workspaces";
    assert.equal(typeof createWorkspacesApi, "function");
    assert.equal(typeof UnsupportedFormatError, "function");
    assert.equal(typeof VfsError, "function");
  `
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow()
})
