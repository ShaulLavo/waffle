import { expect, test } from "bun:test";
import {
  ForkPrecommitCache,
  validateForkExecModule,
} from "../browser/process-broker/fork-precommit.js";
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ExecutableFormatError } from "../proc/start-failure.js";
import { ProcessErrno } from "../proc/types.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { buildWasmFixture } from "./fixtures/s2a2-harness.js";

const ENOEXEC = 45;
const EACCES = 2;
const ENOENT = 44;
const ESRCH = ProcessErrno.SRCH;

function makeResolveMessage(
  transport: ReturnType<typeof createWorkerProcessTransport>,
  executable: string,
  requestId = 1,
  reservationPid = 50,
) {
  return {
    type: "runtime-proc" as const,
    operation: "fork-exec-resolve" as const,
    transport,
    requestId,
    reservationPid,
    executable,
    cwd: "/",
    argv: [executable],
    completion: new SharedArrayBuffer(EXEC_COMPLETION_BYTES),
  };
}

test("Gate 7 (Sol R3 F3): static Wasm format checks reject missing/non-function _start, missing/wrong-kind memory, and compile failure with ENOEXEC and zero cache entry", async () => {
  const validMod = buildWasmFixture("valid");
  const noStartMod = buildWasmFixture("no-start");
  const nonFuncStartMod = buildWasmFixture("nonfunc-start");
  const noMemMod = buildWasmFixture("no-memory");
  const wrongMemMod = buildWasmFixture("wrong-memory");

  // Direct validator checks
  expect(() => validateForkExecModule(validMod, "valid")).not.toThrow();
  expect(() => validateForkExecModule(noStartMod, "no-start")).toThrow(ExecutableFormatError);
  expect(() => validateForkExecModule(nonFuncStartMod, "nonfunc-start")).toThrow(
    ExecutableFormatError,
  );
  expect(() => validateForkExecModule(noMemMod, "no-memory")).toThrow(ExecutableFormatError);
  expect(() => validateForkExecModule(wrongMemMod, "wrong-memory")).toThrow(ExecutableFormatError);

  const registry = new ExecutableRegistry();
  registry.register("valid", { adapter: "preview1", module: validMod });
  registry.register("no-start", { adapter: "preview1", module: noStartMod });
  registry.register("nonfunc-start", { adapter: "preview1", module: nonFuncStartMod });
  registry.register("no-memory", { adapter: "preview1", module: noMemMod });
  registry.register("wrong-memory", { adapter: "preview1", module: wrongMemMod });
  registry.register("bad-wasm", {
    adapter: "preview1",
    module: () => WebAssembly.compile(new Uint8Array([0, 1, 2, 3])),
  });

  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  for (const name of ["no-start", "nonfunc-start", "no-memory", "wrong-memory", "bad-wasm"]) {
    const msg = makeResolveMessage(sender, name, 1, 50);
    await cache.handleResolve(msg, sender, 1, {
      registry,
      executableName: name,
      active: () => true,
    });
    const done = readExecCompletion(msg.completion);
    expect(done).not.toBeNull();
    expect(done!.result).toBe(-ENOEXEC);
    expect(cache.consume(1, 1, 50)).toBeUndefined();
  }

  // Missing executable returns -ENOENT.
  const missingMsg = makeResolveMessage(sender, "does-not-exist", 2, 50);
  await cache.handleResolve(missingMsg, sender, 1, {
    registry,
    executableName: "does-not-exist",
    active: () => true,
  });
  expect(readExecCompletion(missingMsg.completion)?.result).toBe(-ENOENT);

  // Valid target resolves, caches single-use target, and second consume returns undefined.
  const validMsg = makeResolveMessage(sender, "valid", 3, 50);
  await cache.handleResolve(validMsg, sender, 1, {
    registry,
    executableName: "valid",
    active: () => true,
  });
  expect(readExecCompletion(validMsg.completion)?.result).toBe(0);
  const consumed = cache.consume(1, 3, 50);
  expect(consumed?.kind).toBe("module");
  if (consumed?.kind === "module") expect(consumed.module).toBe(validMod);
  expect(cache.consume(1, 3, 50)).toBeUndefined();
});

test("Gate 7 (Sol R3 F3): hosted targets return EACCES in command scopes and ENOEXEC in non-command scopes without ever running the hosted loader", async () => {
  let loaderCalls = 0;
  const registry = new ExecutableRegistry();
  registry.register("hosted-cmd", {
    command: {
      load: () => {
        loaderCalls++;
        throw new Error("hosted loader MUST NOT run for fork-exec");
      },
    },
  });

  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  // 1. Command scope ("guest") denies hosted-cmd: EACCES before loader runs.
  const msgScope = makeResolveMessage(sender, "hosted-cmd", 1, 60);
  await cache.handleResolve(msgScope, sender, 1, {
    registry,
    executableName: "hosted-cmd",
    commandPrograms: "guest",
    active: () => true,
  });
  expect(readExecCompletion(msgScope.completion)?.result).toBe(-EACCES);
  expect(loaderCalls).toBe(0);

  // 2. Non-command scope (ordinary admission allows hosted-cmd): ENOEXEC before loader runs!
  const msgOrdinary = makeResolveMessage(sender, "hosted-cmd", 2, 60);
  await cache.handleResolve(msgOrdinary, sender, 1, {
    registry,
    executableName: "hosted-cmd",
    active: () => true,
  });
  expect(readExecCompletion(msgOrdinary.completion)?.result).toBe(-ENOEXEC);
  expect(loaderCalls).toBe(0);
});

test("Gate 7: stopped-image waiter settles immediately with -ESRCH while shared loader stays live for sibling image, and late settlement is discarded", async () => {
  const validMod = buildWasmFixture("valid");
  const deferred = Promise.withResolvers<WebAssembly.Module>();
  let loadCount = 0;
  const registry = new ExecutableRegistry();
  registry.register("slow-bin", {
    adapter: "preview1",
    module: () => {
      loadCount++;
      return deferred.promise;
    },
  });

  const cache = new ForkPrecommitCache();
  const senderA = createWorkerProcessTransport({ capacity: 4, pid: 10 });
  const senderB = createWorkerProcessTransport({ capacity: 4, pid: 11 });
  const msgA = makeResolveMessage(senderA, "slow-bin", 1, 70);
  const msgB = makeResolveMessage(senderB, "slow-bin", 1, 71);

  let activeA = true;
  const pA = cache.handleResolve(msgA, senderA, 100, {
    registry,
    executableName: "slow-bin",
    active: () => activeA,
  });
  const pB = cache.handleResolve(msgB, senderB, 200, {
    registry,
    executableName: "slow-bin",
    active: () => true,
  });
  // Wait until the shared loader has been invoked and parked on deferred.promise.
  for (let i = 0; i < 20 && loadCount === 0; i++) await Promise.resolve();
  expect(loadCount).toBe(1);

  // Stop Image A while the shared loader is still pending: A wakes immediately with -ESRCH!
  activeA = false;
  cache.evictImage(100, senderA.pid);
  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);
  expect(readExecCompletion(msgB.completion)).toBeNull();

  // Now resolve the shared loader: Image B succeeds, and Image A's late settlement is discarded!
  deferred.resolve(validMod);
  await Promise.all([pA, pB]);

  expect(readExecCompletion(msgA.completion)?.result).toBe(-ESRCH);
  expect(cache.consume(100, 1, 70)).toBeUndefined();
  expect(readExecCompletion(msgB.completion)?.result).toBe(0);
  const consumedB = cache.consume(200, 1, 71);
  expect(consumedB?.kind).toBe("module");
  expect(loadCount).toBe(1);
});

test("Gate 7: stale cached precommit target is evicted on next request, owner refusal, mismatched pid, FORK_EXIT, and image retirement", async () => {
  const validMod = buildWasmFixture("valid");
  const registry = new ExecutableRegistry();
  registry.register("bin", { adapter: "preview1", module: validMod });
  const cache = new ForkPrecommitCache();
  const sender = createWorkerProcessTransport({ capacity: 4 });

  const prime = async (requestId: number, reservationPid: number) => {
    const msg = makeResolveMessage(sender, "bin", requestId, reservationPid);
    await cache.handleResolve(msg, sender, 1, {
      registry,
      executableName: "bin",
      active: () => true,
    });
    expect(readExecCompletion(msg.completion)?.result).toBe(0);
  };

  // 1. Evicted on owner refusal / advance past requestId.
  await prime(5, 80);
  cache.evictOnRequest(1, 5);
  expect(cache.consume(1, 5, 80)).toBeUndefined();

  // 2. Evicted when consume sees a newer requestId or different reservationPid.
  await prime(6, 80);
  expect(cache.consume(1, 7, 80)).toBeUndefined();
  expect(cache.consume(1, 6, 80)).toBeUndefined();

  await prime(8, 80);
  expect(cache.consume(1, 8, 81)).toBeUndefined();
  expect(cache.consume(1, 8, 80)).toBeUndefined();

  // 3. Evicted on FORK_EXIT / image retirement (evictImage).
  await prime(9, 82);
  cache.evictImage(1);
  expect(cache.consume(1, 9, 82)).toBeUndefined();
});
