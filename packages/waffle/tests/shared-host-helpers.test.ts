import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { createRing, RingReader, RingWriter } from "../browser/net/ring.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  allocateSharedControl as allocateFromAllocator,
  installSharedControlAllocator as installFromAllocator,
} from "../memory/allocator.js";
import {
  allocateSharedControl as allocateFromControl,
  installSharedControlAllocator as installFromControl,
} from "../memory/control.js";
import {
  hasAtomicsWaitAsync,
  isSharedArrayBuffer,
  tryAtomicsWaitAsync,
} from "../proc/intrinsics/host.js";
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  waitForVfsQuiescence,
} from "../vfs/runtime-bridge.js";
import { isolatedProcess } from "./fixtures/isolated-process.js";
import { replaceNativeProperty } from "./fixtures/native-property.js";

const root = resolve(import.meta.dir, "..");

function replaceGlobal(target: object, key: PropertyKey, value: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  };
}

test("memory/control.ts re-exports the single realm allocator from memory/allocator.ts", () => {
  expect(allocateFromControl).toBe(allocateFromAllocator);
  expect(installFromControl).toBe(installFromAllocator);
});

test("memory/allocator.ts standalone fallback uses the captured SharedArrayBuffer constructor", () => {
  const initial = allocateFromAllocator(16);
  expect(isSharedArrayBuffer(initial)).toBe(true);
  expect(initial.byteLength).toBe(16);

  let customCalls = 0;
  const restoreGlobal = replaceGlobal(
    globalThis,
    "SharedArrayBuffer",
    function ReplacedSharedArrayBuffer() {
      throw new Error("live global SharedArrayBuffer reached");
    },
  );
  try {
    const fallback = allocateFromAllocator(24);
    expect(isSharedArrayBuffer(fallback)).toBe(true);
    expect(fallback.byteLength).toBe(24);

    const restoreAllocator = installFromAllocator((length) => {
      customCalls++;
      expect(length).toBe(32);
      return fallback;
    });
    try {
      expect(allocateFromControl(32)).toBe(fallback);
      expect(customCalls).toBe(1);
    } finally {
      restoreAllocator();
    }

    const restoredFallback = allocateFromControl(8);
    expect(isSharedArrayBuffer(restoredFallback)).toBe(true);
    expect(restoredFallback.byteLength).toBe(8);
    expect(customCalls).toBe(1);
  } finally {
    restoreGlobal();
  }
});

test("proc/intrinsics/host.ts exposes captured hasAtomicsWaitAsync and tryAtomicsWaitAsync", async () => {
  expect(hasAtomicsWaitAsync).toBe(true);
  const words = new Int32Array(new SharedArrayBuffer(4));
  expect(tryAtomicsWaitAsync(words, 0, 1)).toEqual({ async: false, value: "not-equal" });

  const restoreGlobal = replaceGlobal(Atomics, "waitAsync", () => {
    throw new Error("live Atomics.waitAsync reached");
  });
  try {
    const pending = tryAtomicsWaitAsync(words, 0, 0);
    expect(pending).not.toBeNull();
    expect(pending?.async).toBe(true);
    Atomics.store(words, 0, 1);
    Atomics.notify(words, 0);
    expect(await pending?.value).toBe("ok");
  } finally {
    restoreGlobal();
  }
});

test("proc/intrinsics/host.ts degrades cleanly when Atomics.waitAsync is absent at capture", async () => {
  const built = await Bun.build({
    entrypoints: [resolve(root, "proc/intrinsics/host.ts")],
    target: "browser",
    format: "cjs",
  });
  expect(built.success).toBe(true);
  const source = await built.outputs[0]!.text();
  const result = runInNewContext(
    `
    Object.defineProperty(Atomics, "waitAsync", { configurable: true, writable: true, value: undefined });
    const module = { exports: {} };
    (function (module, exports) { ${source} })(module, module.exports);
    const api = module.exports;
    const words = new Int32Array(new SharedArrayBuffer(4));
    JSON.stringify({
      has: api.hasAtomicsWaitAsync,
      tried: api.tryAtomicsWaitAsync(words, 0, 0),
    });
    `,
    {
      crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      AbortSignal,
      EventTarget,
      TextEncoder,
      TextDecoder,
    },
  ) as string;
  expect(result).toBe('{"has":false,"tried":null}');
});

test("RingReader and RingWriter honor captured waitAsync and explicit null fallback", async () => {
  const sab = createRing();
  const writer = new RingWriter(sab);
  const reader = new RingReader(sab);
  const fallbackReader = new RingReader(sab, null);

  expect(fallbackReader.waitAsync(fallbackReader.generation())).toBeNull();

  const restoreGlobal = replaceGlobal(Atomics, "waitAsync", () => {
    throw new Error("live Atomics.waitAsync reached by ring");
  });
  try {
    const seen = reader.generation();
    const waiting = reader.waitAsync(seen);
    expect(waiting).not.toBeNull();
    await writer.write(1, 2, new Uint8Array([4, 5, 6]));
    expect(await waiting).toBe("ok");
    const records = reader.drain();
    expect(records).toHaveLength(1);
    expect(records[0]?.handle).toBe(1);
  } finally {
    restoreGlobal();
    writer.dispose();
  }
});

test("waitForVfsQuiescence uses captured atomicsWaitAsync instead of live Atomics.waitAsync", async () => {
  const identity = allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
  });
  const sectionCells = new Int32Array(identity.sections);
  Atomics.store(sectionCells, 0, 1);

  const restoreGlobal = replaceGlobal(Atomics, "waitAsync", () => {
    throw new Error("live Atomics.waitAsync reached by runtime-bridge");
  });
  try {
    const quiesced = waitForVfsQuiescence(identity);
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    Atomics.store(sectionCells, 0, 0);
    Atomics.notify(sectionCells, 0);
    await quiesced;
  } finally {
    restoreGlobal();
  }
  const ownRevocation = identity.revocations.at(-1)!;
  expect(Atomics.load(new Int32Array(ownRevocation), 0)).toBe(1);
});

test("isolatedProcess forwards atomicsWaitAsyncBigInt through isolated.atomics.waitAsync", async () => {
  const isolated = await isolatedProcess();
  const { runCommand } =
    isolated.load<typeof import("../proc/command-runner.js")>("command-runner");
  const { packedControl, TaggedCells } =
    isolated.load<typeof import("../proc/control.js")>("control");
  const { outcomeWord } = isolated.load<typeof import("../proc/outcome.js")>("outcome");
  const { createSignalState } = isolated.load<typeof import("../proc/signals.js")>("signals");
  const { createWorkerProcessTransport } =
    isolated.load<typeof import("../proc/worker-client.js")>("worker-client");

  let bigIntWaitCalls = 0;
  const nativeWaitAsync = Atomics.waitAsync;
  replaceNativeProperty(isolated.atomics, "waitAsync", {
    writable: true,
    value: (array: Int32Array | BigInt64Array, index: number, value: number | bigint) => {
      if (array instanceof BigInt64Array) {
        bigIntWaitCalls++;
        return nativeWaitAsync(array, index, BigInt(value));
      }
      return nativeWaitAsync(array, index, Number(value));
    },
  });

  const descriptors = new DescriptorTable();
  const transport = createWorkerProcessTransport();
  const interruptCells = new BigInt64Array(new SharedArrayBuffer(8));
  Atomics.store(interruptCells, 0, packedControl(1, 0));
  const interrupt = new TaggedCells(interruptCells, 1);
  const requestedSignal = new Int32Array(new SharedArrayBuffer(4));
  const signalState = createSignalState();
  const outcome = outcomeWord();
  const done = Promise.withResolvers<number>();
  const revocations = new Set<() => void>();
  const run = async () => 0;
  const handle = runCommand(
    {
      processIdentity: { pid: 1, parentPid: 0 },
      generation: 1,
      observation: transport,
      pid: 1,
      parentPid: 0,
      job: 1,
      request: { executable: "/bin/test", argv: ["test"], env: {}, cwd: "/", job: 1, fds: [] },
      descriptors,
      interrupt,
      requestedSignal,
      signalState,
      outcome,
      command: {
        kind: "command",
        definition: { load: async () => run },
        run,
      },
      started: () => true,
      exit: (code) => {
        for (const hook of revocations) hook();
        done.resolve(code);
      },
      fail: (error) => done.reject(error),
      startFailed: (error) => done.reject(error),
      defaultSignal: () => {},
      registerRevocation: (hook) => {
        revocations.add(hook);
        return () => revocations.delete(hook);
      },
    },
    {
      processes: { snapshot: () => [] },
      signals: null,
    },
  );
  try {
    expect(await done.promise).toBe(0);
    expect(bigIntWaitCalls).toBeGreaterThanOrEqual(1);
  } finally {
    await handle.terminate();
    descriptors.dispose();
  }
});
