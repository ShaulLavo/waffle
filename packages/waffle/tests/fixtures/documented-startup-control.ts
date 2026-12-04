import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mode = process.argv[3] ?? "filesystem";
const nativeWorker = globalThis.Worker;
const nativeFetch = globalThis.fetch;
const nativeLog = console.log;
const workers: Worker[] = [];
const workerPaths: string[] = [];
const logs: unknown[][] = [];
const body = { textContent: "" };

Object.assign(globalThis, {
  document: {
    body,
    head: { appendChild() {} },
    querySelector: () => null,
    getElementsByTagName: () => [],
    createElement() {
      return { relList: { supports: () => true } };
    },
  },
});

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

if (mode === "quickstart") {
  console.log = (...args: unknown[]) => {
    logs.push(args);
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = requestUrl(input);
    if (target.startsWith("file://")) {
      const bytes = await Bun.file(fileURLToPath(target)).arrayBuffer();
      return new Response(bytes, { status: 200 });
    }
    return nativeFetch(input, init);
  }) as typeof fetch;
}

const allowedWorker =
  mode === "quickstart"
    ? /\/assets\/(fs|preview1|notification|process-owner)-worker-[\w-]+\.js$/
    : /\/assets\/fs-worker-[\w-]+\.js$/;

globalThis.Worker = new Proxy(nativeWorker, {
  construct(target, args) {
    const requested = String(args[0]);
    assert.match(requested, allowedWorker);
    if (mode === "filesystem") assert.equal(args[1]?.name, "waffle-fs");
    assert(existsSync(fileURLToPath(requested)));
    const worker = Reflect.construct(target, args);
    workers.push(worker);
    workerPaths.push(requested);
    return worker;
  },
});

let startup: Promise<void> | undefined;
try {
  await import(process.argv[2]!);
  startup = Reflect.get(globalThis, "documentedStartup");
  assert(startup instanceof Promise);
  await startup;
  assert.deepEqual(Reflect.get(globalThis, "documentedPlatform"), {
    kind: "unbounded",
    source: "default",
  });
  if (mode === "filesystem") {
    assert.equal(body.textContent, "hello from Waffle");
    assert.equal(workers.length, 1);
  } else {
    assert(workerPaths.some((path) => /\/assets\/fs-worker-[\w-]+\.js$/.test(path)));
    assert(workerPaths.some((path) => /\/assets\/preview1-worker-[\w-]+\.js$/.test(path)));
    assert(workerPaths.some((path) => /\/assets\/notification-worker-[\w-]+\.js$/.test(path)));
    assert.deepEqual(logs, [["hello from waffle", { kind: "exited", code: 0, status: 0 }]]);
  }
} finally {
  console.log = nativeLog;
  globalThis.fetch = nativeFetch;
  await startup?.catch(() => {});
  await Promise.all(workers.map((worker) => worker.terminate()));
}
