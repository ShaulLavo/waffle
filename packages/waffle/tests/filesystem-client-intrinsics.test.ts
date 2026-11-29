import * as requests from "../fs/request-memory.js";
import { expect, test } from "bun:test";
import { isolatedFilesystemClient } from "./fixtures/filesystem-client-internals.js";
import type { FilesystemCompletion } from "../fs/client.ts";
import * as protocol from "../fs/protocol.ts";
import * as native from "../proc/intrinsics.ts";
import { EpochCache } from "../fs/client/epoch-cache.ts";
import { localPublication } from "../fs/publication-internal.ts";
import { mutationIntent } from "../fs/publication.ts";
import { takeResolveObservation } from "../fs/traversal/resolve-observation.ts";
import {
  CLIENT_MODE,
  CLIENT_MODE_NO_CLIENT_CACHE,
  CLIENT_MODE_NO_DIRECT_IO,
  SharedFilesystemState,
} from "../fs/shared.ts";
import { SHARED_ROOT_BYTES } from "../fs/storage/storage-geometry.ts";
import { poisonProcessIntrinsics, type IntrinsicsReport } from "./fixtures/process-intrinsics.ts";

/** Exercise the actual client with explicit protocol/shared boundaries. Those modules have
 * their own shared-state responsibilities; their implementations are not under test here.
 * No ports, services, module mocks, or background workers are created by this fixture. */
function fixture(overrides: Partial<typeof native> = {}) {
  const posted: { message: unknown; transfer: unknown[] }[] = [];
  const connection = (): protocol.FilesystemConnection => {
    const requestBudget = requests.createRequestBudget();
    const revocation = new native.SharedArrayBufferConstructor(4);
    return {
      requestBudget,
      requests: new requests.FilesystemRequestPool(requestBudget).take(revocation),
      port: {
        start() {},
        close() {},
        // A real port converts its transfer list; walk it the same way under poisoned natives.
        postMessage(message: unknown, list?: Iterable<unknown>) {
          const transfer: unknown[] = [];
          if (list) for (const item of list) transfer[transfer.length] = item;
          posted[posted.length] = { message, transfer };
        },
      } as unknown as MessagePort,
      epoch: new native.SharedArrayBufferConstructor(4),
      signal: new native.SharedArrayBufferConstructor(8),
      revocations: [revocation],
      shared: new native.SharedArrayBufferConstructor(4),
      segments: [],
      capabilities: new native.SharedArrayBufferConstructor(protocol.CAPABILITY_LENGTH * 4),
      sections: new native.SharedArrayBufferConstructor(protocol.FILESYSTEM_SECTION_BYTES),
      owner: 1,
      maxBytes: protocol.PAGE,
      ownerStates: new native.SharedArrayBufferConstructor(8),
      reservations: [],
    };
  };
  const source = connection(),
    target = connection();
  const targetCapabilities = new native.Int32ArrayConstructor(target.capabilities);
  for (let index = 0; index < native.typedArrayLength(targetCapabilities); index++)
    targetCapabilities[index] = -1;
  targetCapabilities[0] = 0;
  const capabilities = new native.Int32ArrayConstructor(source.capabilities);
  capabilities[protocol.CAPABILITY_HEADER] = 7;
  capabilities[protocol.CAPABILITY_HEADER + 1] = 1;
  const revocation = new native.Int32ArrayConstructor(source.revocations[0]!);
  const signal = new native.Int32ArrayConstructor(source.signal);
  const revoked = () => native.atomicsLoad(revocation, 0) !== 0;
  const wake = () => {
    native.atomicsAdd(signal, 0, 1);
    native.atomicsNotify(signal, 0);
  };
  // Revocation and transport failure wake the transport word, then everything on word 0.
  const wakeTransport = () => {
    native.atomicsAdd(signal, protocol.SIGNAL_TRANSPORT, 1);
    native.atomicsNotify(signal, protocol.SIGNAL_TRANSPORT);
    wake();
  };
  // Predeclare every allocation so the observer recognizes buffers created after poisoning.
  const allocations = [new native.SharedArrayBufferConstructor(8)];
  let allocation = 0;
  const captures = {
    ...native,
    ...overrides,
    SharedArrayBufferConstructor: new Proxy(native.SharedArrayBufferConstructor, {
      construct(_target, args) {
        const buffer = allocations[allocation++];
        if (!buffer || native.sharedArrayBufferByteLength(buffer) !== args[0])
          throw new Error("unexpected client allocation");
        return buffer;
      },
    }),
  };
  const bindings = {
    allocateSharedControl: (length: number) => new captures.SharedArrayBufferConstructor(length),
    EpochCache,
    localPublication,
    mutationIntent,
    takeResolveObservation,
    ...protocol,
    ...requests,
    ...captures,
    pack: () => new native.Uint8ArrayConstructor(),
    unpack: (bytes: Uint8Array) => bytes,
    isRevoked: revoked,
    sharedRevoked: () => revoked,
    wake,
    wakeTransport,
    reapFilesystem() {},
    releaseFilesystemReservation(reservation: protocol.FilesystemReservation) {
      native.atomicsStore(new native.Int32ArrayConstructor(reservation.state), 0, 2);
    },
    FilesystemSection: class {
      enter() {}
      exit() {}
    },
    SharedFilesystemState: class {
      isDirectDisabled() {
        return false;
      }
      isUnlinked() {
        return false;
      }
    },
    fixedWriteSources: (chunks: readonly Uint8Array[]) => chunks,
  };
  const Client = isolatedFilesystemClient(bindings);
  const client = new Client(source);
  const buffers = allocations.concat([
    source.requests.data,
    source.requests.control,
    source.requestBudget,
    source.capabilities,
    source.epoch,
    source.signal,
    source.revocations[0]!,
    source.sections,
    target.capabilities,
    target.epoch,
    target.signal,
    target.revocations[0]!,
    target.sections,
  ]);
  return { client, source, target, buffers, capabilities, revocation, wakeTransport, posted };
}

const LARGE = 70_000;

test("the private input branch stays out of guest intrinsics and rolls back its failures", () => {
  const backing = new native.ArrayBufferConstructor(LARGE);
  const { client, source, buffers, posted } = fixture({
    ArrayBufferConstructor: new Proxy(native.ArrayBufferConstructor, {
      construct: () => backing,
    }),
  });
  const data = new native.Uint8ArrayConstructor(LARGE);
  data[0] = 9;
  let completion: FilesystemCompletion | undefined;
  let report: IntrinsicsReport | undefined;
  const observer = poisonProcessIntrinsics(buffers);
  observer.track(backing as unknown as SharedArrayBuffer);
  try {
    completion = client.submit("write", [], data, 200_000);
  } finally {
    report = observer.restore();
  }
  expect(report.leaks).toEqual([]);
  expect(native.typedArrayLength(requests.requestBytes(completion.buffer))).toBe(protocol.PAGE);
  expect(completion.buffer.privateBytes).toBe(LARGE);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.transfer).toEqual([backing]);
  expect(new native.Uint8ArrayConstructor(backing)[0]).toBe(9);
  completion.release();
  requests.releaseRequestBuffer(completion.buffer, requests.REQUEST_SERVICE);
  expect(requests.requestMemoryResources(source.requests).privateBytes).toBe(0);
  client.dispose();
});

function failingPrivateBranch(
  overrides: Partial<typeof native>,
  expected: { errno?: number; message?: string },
): void {
  const { client, source, posted } = fixture(overrides);
  const before = requests.requestBudgetBytes(source.requestBudget);
  let failure: unknown;
  try {
    client.submit("write", [], new native.Uint8ArrayConstructor(LARGE));
  } catch (error) {
    failure = error;
  }
  if (expected.errno !== undefined) {
    expect(failure).toBeInstanceOf(protocol.FilesystemError);
    expect((failure as protocol.FilesystemError).errno).toBe(expected.errno);
  }
  if (expected.message) expect(String(failure)).toContain(expected.message);
  expect(posted).toHaveLength(0);
  expect(requests.requestMemoryResources(source.requests)).toMatchObject({
    requests: 0,
    pendingBytes: 0,
    privateBytes: 0,
    namespaceRequests: 0,
  });
  // The arena block's growth stays charged; the private input does not.
  expect(requests.requestBudgetBytes(source.requestBudget) - before).toBeLessThan(LARGE);
  client.dispose();
}

test("a private allocation RangeError becomes errno 48 after a single rollback", () => {
  failingPrivateBranch(
    {
      ArrayBufferConstructor: new Proxy(native.ArrayBufferConstructor, {
        construct() {
          throw new RangeError("simulated private allocation refusal");
        },
      }),
    },
    { errno: 48 },
  );
});

test("a failed private copy rolls back without posting", () => {
  failingPrivateBranch(
    {
      typedArraySet: ((target: Uint8Array, source: Uint8Array, offset?: number) => {
        if (native.typedArrayLength(target) === LARGE) throw new TypeError("simulated copy fault");
        native.typedArraySet(target, source, offset);
      }) as typeof native.typedArraySet,
    },
    { message: "simulated copy fault" },
  );
});

test("direct-disabled reads cross the file I/O owner through captured byte copies", () => {
  const destination = new native.Uint8ArrayConstructor(2);
  const payload = new native.Uint8ArrayConstructor([65, 66]);
  let copies = 0;
  const { client, buffers } = fixture({
    typedArraySet: ((target: Uint8Array, source: Uint8Array, offset?: number) => {
      if (target === destination) copies++;
      native.typedArraySet(target, source, offset);
    }) as typeof native.typedArraySet,
  });
  const submit = client.submit.bind(client);
  let reply: FilesystemCompletion | undefined;
  client.submit = (...args) => {
    reply = submit(...args);
    reply.cells[0] = protocol.State.Complete;
    reply.cells[2] = payload.length;
    reply.cells[4] = 1;
    native.typedArraySet(requests.requestBytes(reply.buffer), payload);
    return reply;
  };
  const control = {
    checkFatal() {},
    pending: () => false,
    wait() {
      throw new Error("ready reply unexpectedly waited");
    },
  };
  const observer = poisonProcessIntrinsics(buffers);
  let result: unknown;
  let report: IntrinsicsReport;
  try {
    result = client.directDisabledIO("read", 7, destination, 0, control);
  } finally {
    report = observer.restore();
    if (reply) requests.releaseRequestBuffer(reply.buffer, requests.REQUEST_SERVICE);
    client.dispose();
  }
  expect(report.leaks).toEqual([]);
  expect(result).toBe(2);
  expect(copies).toBe(1);
  expect(destination).toEqual(payload);
});

test("filesystem client keeps completion, capability, and revocation views out of guest intrinsics", async () => {
  const { client, source, target, buffers, capabilities, revocation, wakeTransport } = fixture();
  const payload = new native.Uint8ArrayConstructor([65, 66]);
  let report: IntrinsicsReport | undefined;
  let copied: Uint8Array | undefined, copiedAsync: Uint8Array | undefined;
  let cancelled: unknown;
  let remaining = -1,
    references = -1,
    reservations = -1;
  const observer = poisonProcessIntrinsics(buffers);
  try {
    const complete = client.submit("read", [], payload, 4);
    complete.cells[0] = protocol.State.Complete;
    complete.cells[2] = 2;
    complete.cells[4] = 1;
    native.typedArraySet(requests.requestBytes(complete.buffer), payload);
    copied = complete.wait();

    const completeAsync = client.submit("read", [], payload, 4);
    completeAsync.cells[0] = protocol.State.Complete;
    completeAsync.cells[2] = 2;
    completeAsync.cells[4] = 1;
    native.typedArraySet(requests.requestBytes(completeAsync.buffer), payload);
    copiedAsync = await completeAsync.value();
    completeAsync.release();

    const pending = client.submit("read", [], payload, 4);
    const waiting = pending.value().catch((error) => {
      cancelled = error;
    });
    client.retain(7);
    const reservation = client.reserve(7, target);
    client.adopt(reservation);
    client.releaseReservation(reservation);
    client.release(7);
    references = capabilities[protocol.CAPABILITY_HEADER + 1]!;
    reservations = target.reservations.length;

    // The live revocation watcher cancels pending completions and wakes their value waiters.
    native.atomicsStore(revocation, 0, 1);
    wakeTransport();
    await waiting;
    complete.release();
    pending.release();
    client.dispose();
    remaining = native.mapSize(client.completions);
  } finally {
    report = observer.restore();
    // Disposal is idempotent and also covers a failure before the observed disposal path.
    client.dispose();
    source.port.close();
    target.port.close();
  }
  expect(report.leaks).toEqual([]);
  expect(report.canaries).toContain("Atomics.load");
  expect(report.canaries).toContain("TypedArray.subarray");
  expect(report.canaries).toContain("Map.set");
  expect(copied).toEqual(payload);
  expect(copiedAsync).toEqual(payload);
  expect(native.isSharedArrayBuffer(native.typedArrayBuffer(copied!))).toBe(false);
  expect(native.isSharedArrayBuffer(native.typedArrayBuffer(copiedAsync!))).toBe(false);
  expect(cancelled).toBeInstanceOf(protocol.FilesystemError);
  expect((cancelled as protocol.FilesystemError).errno).toBe(11);
  expect(remaining).toBe(0);
  expect(references).toBe(1);
  expect(reservations).toBe(1);
});

test("the client's epoch caches keep capability-bearing answers out of guest intrinsics", () => {
  // A tracked private buffer stands in for the capability an answer names.
  const secret = new native.SharedArrayBufferConstructor(8);
  const answer = (index: number) => ({ index, capability: { held: secret } });
  const cache = new EpochCache<number, ReturnType<typeof answer>>(2);
  const seen: (number | undefined)[] = [];
  let report: IntrinsicsReport | undefined;
  let observer = poisonProcessIntrinsics([secret]);
  try {
    cache.set(1, answer(1), 2);
    cache.set(2, answer(2), 2);
    seen.push(cache.get(1, 2)?.index);
    // Insertion past the bound evicts the oldest; replacement keeps the count.
    cache.set(3, answer(3), 2);
    cache.set(3, answer(33), 2);
    seen.push(cache.get(1, 2)?.index, cache.get(2, 2)?.index, cache.get(3, 2)?.index);
    // A newer epoch drops every older answer.
    cache.set(4, answer(4), 4);
    seen.push(cache.get(2, 4)?.index, cache.get(4, 4)?.index, cache.get(4, 2)?.index);
    cache.clear();
    seen.push(cache.get(4, 4)?.index);
  } finally {
    report = observer.restore();
  }
  expect(report.leaks).toEqual([]);
  expect(seen).toEqual([1, undefined, 2, 33, undefined, 4, undefined, undefined]);
  // Control: the observer reports the same answer stored in an ordinary map.
  const plain = new Map<number, ReturnType<typeof answer>>();
  observer = poisonProcessIntrinsics([secret]);
  try {
    plain.set(1, answer(1));
  } finally {
    report = observer.restore();
  }
  expect(report.leaks).toContain("Map.set");
});

test("real SharedFilesystemState.isDirectDisabled and protocol wakes stay out of guest intrinsics", () => {
  const sharedBuffer = new native.SharedArrayBufferConstructor(SHARED_ROOT_BYTES);
  const signalBuffer = new native.SharedArrayBufferConstructor(8);
  const state = new SharedFilesystemState(sharedBuffer, protocol.PAGE, 1);
  state.setClientMode(CLIENT_MODE_NO_DIRECT_IO | CLIENT_MODE_NO_CLIENT_CACHE);
  const connection = { signal: signalBuffer } as protocol.FilesystemIdentity;
  let directDisabled = false;
  let cacheDisabled = false;
  let report: IntrinsicsReport | undefined;
  const observer = poisonProcessIntrinsics([sharedBuffer, signalBuffer]);
  try {
    directDisabled = state.isDirectDisabled();
    cacheDisabled = state.isClientCacheDisabled();
    protocol.wake(connection);
    protocol.wakeTransport(connection);
  } finally {
    report = observer.restore();
  }
  expect(report.leaks).toEqual([]);
  expect(directDisabled).toBe(true);
  expect(cacheDisabled).toBe(true);
  expect(
    native.atomicsLoad(new native.Int32ArrayConstructor(sharedBuffer), CLIENT_MODE) &
      CLIENT_MODE_NO_DIRECT_IO,
  ).toBe(CLIENT_MODE_NO_DIRECT_IO);
  expect(native.atomicsLoad(new native.Int32ArrayConstructor(signalBuffer), 0)).toBe(2);
  expect(
    native.atomicsLoad(new native.Int32ArrayConstructor(signalBuffer), protocol.SIGNAL_TRANSPORT),
  ).toBe(1);
});
