import { fixtureSpawnRequest as request } from "./fixtures/spawn-request.ts";

import { TestVfs as MemFS } from "./vfs-test-fs.js";

import { afterEach, expect, test } from "bun:test";
import {
  DescriptorTable,
  OpenDescription,
  type Descriptor,
  type Resource,
  type Stream,
} from "../core/descriptors.js";

type ProcessSupervisor = import("../proc/supervisor.js").ProcessSupervisor;

import type {
  WorkerDescriptorCodec,
  WorkerProcessMessage,
  WorkerProcessTransport,
} from "../proc/worker-client.js";

import type { ProcessContext, ProcessHandle } from "../proc/types.js";
import { isolatedProcess } from "./fixtures/isolated-process.js";
import { OutcomeCell } from "../proc/outcome.js";
import { createOwnerCommits, createOwnerHarness } from "./owner-harness.js";
import { SignalClaim } from "../proc/signals.js";
import { spawnBlocking } from "./support/spawn.js";

const isolated = await isolatedProcess();
const Atomics = isolated.atomics;
const { ProcessABI } = isolated.load<typeof import("../proc/abi.js")>("abi");
const {
  collectDirectoryProcess,
  collectDirectoryJob,
  directorySlots,
  directoryJobs,
  directoryJob,
  directoryProcesses,
  directoryGroups,
  findDirectoryJob,
  confirmDirectoryProcess,
  helpDirectoryJobs,
  peekDirectoryJob,
  peekDirectoryProcess,
  reserveDirectoryProcess,
  reserveDirectorySpawn,
  createDirectoryLifetime,
  settleDirectoryJobLifetimes,
} = isolated.load<typeof import("../proc/directory.js")>("directory");
const { ProcessIdentityAllocator } =
  isolated.load<typeof import("../proc/identity.js")>("identity");
const {
  packedControl,
  controlLoad,
  controlStore,
  controlCas,
  controlExchange,
  controlAdd,
  controlWait,
  controlNotify,
} = isolated.load<typeof import("../proc/control.js")>("control");
const { ExecutableRegistry } = isolated.load<typeof import("../proc/registry.js")>("registry");
const { ProcessSupervisor } = isolated.load<typeof import("../proc/supervisor.js")>("supervisor");
const { SignalDisposition, setSignalDisposition } =
  isolated.load<typeof import("../proc/signals.js")>("signals");
const { captureNativeReturn } =
  isolated.load<typeof import("../proc/observation.js")>("observation");
const { claimOutcome, readOutcome } = isolated.load<typeof import("../proc/outcome.js")>("outcome");
const { WorkerProcessBroker } =
  isolated.load<typeof import("../proc/worker-broker.js")>("worker-broker");
const {
  createWorkerProcessTransport,
  confirmWorkerProcessJob,
  installWorkerBindings,
  WorkerProcessClient,
  workerProcessState,
} = isolated.load<typeof import("../proc/worker-client.js")>("worker-client");
const { publishHostSpawn } =
  isolated.load<typeof import("../proc/owner/host-spawn.js")>("owner/host-spawn");
const { PipePublicationRegistry } = isolated.load<typeof import("../proc/pipes.js")>("pipes");
const { WorkerPipeHost, createWorkerPipeCodec } =
  isolated.load<typeof import("../proc/worker-pipes.js")>("worker-pipes");
const { ProcessErrno, ProcessError } = isolated.load<typeof import("../proc/types.js")>("types");

const cleanups: (() => void)[] = [];
afterEach(() => {
  // Every cleanup runs; one that throws (the owner harness reports a hang) must not skip the rest.
  const failures: unknown[] = [];
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "cleanup failed");
});
const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

function expectErrno(operation: () => unknown, errno: number): void {
  let error: unknown;
  try {
    operation();
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ name: "ProcessError", errno });
}
/**
 * A fake description token. It is plain data, as every "plain" wire resource must be: its
 * shared cells stay in this realm, under `ref`, where the in-process owner and page find them.
 */
interface Token {
  ref: number;
  pid: number;
  /** Opaque to the process owner, which retains only real pipe and PTY tokens. */
  kind: "fake";
  resource: "pipe" | "directory";
}
interface TokenCells {
  state: SharedArrayBuffer;
  lifetime: SharedArrayBuffer;
}
function fakeCodec() {
  const states = new WeakMap<Resource, SharedArrayBuffer>();
  const cells = new Map<number, TokenCells>();
  const token = (state: SharedArrayBuffer, pid: number, resource: Token["resource"]): Token => {
    const ref = cells.size + 1;
    cells.set(ref, { state, lifetime: new SharedArrayBuffer(4) });
    return { ref, pid, kind: "fake", resource };
  };
  const cellsOf = (value: Token) => {
    const found = cells.get(value.ref);
    if (!found) throw new Error("unknown fake token");
    return found;
  };
  const release = (value: Token) => {
    const { state, lifetime } = cellsOf(value);
    if (controlCas(new Int32Array(lifetime), 0, 0, 1) !== 0) return;
    const counts = new Int32Array(state);
    Atomics.sub(counts, 0, 1);
    Atomics.add(counts, 1, 1);
  };
  const resource = (value: Token): Resource => {
    const { state } = cellsOf(value);
    const opened: Resource =
      value.resource === "directory"
        ? { kind: "directory", handle: 42 }
        : {
            kind: "pipe",
            read: () => 0,
            write: (chunks) => chunks.reduce((n, chunk) => n + chunk.length, 0),
            readiness: () => ({ readable: true, writable: true, hangup: false }),
            forProcess: () => opened as Stream,
            revoke: () => {
              Atomics.add(new Int32Array(state), 2, 1);
            },
            close: () => release(value),
          };
    states.set(opened, state);
    return opened;
  };
  const codec: WorkerDescriptorCodec = {
    export(source: Descriptor, pid: number) {
      const state = states.get(source.resource);
      if (!state) throw new Error("unknown resource");
      if (source.resource.kind !== "pipe" && source.resource.kind !== "directory")
        throw new Error("unsupported test resource");
      Atomics.add(new Int32Array(state), 0, 1);
      return token(state, pid, source.resource.kind);
    },
    import(value) {
      const imported = value as Token;
      return new OpenDescription(resource(imported), () => release(imported));
    },
    discard(value) {
      release(value as Token);
    },
  };
  return {
    codec,
    source(descriptors: DescriptorTable, kind: Token["resource"] = "pipe") {
      const state = new SharedArrayBuffer(12);
      controlStore(new Int32Array(state), 0, 1);
      const opened = token(state, 1, kind);
      const fd = descriptors.open(resource(opened), 127n, 63n, () => release(opened));
      return { fd, counts: new Int32Array(state) };
    },
  };
}
async function fixture(
  options: {
    capacity?: number;
    launch?(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
    activate?: (supervisor: ProcessSupervisor) => Promise<ProcessSupervisor>;
    beforeActivation?(supervisor: ProcessSupervisor): void;
    terminate?(): void | Promise<void>;
    quiesce?(pid: number): void | Promise<void>;
    onError?(error: unknown): void;
    rejectedQuiesce?(pid: number): void | Promise<void>;
    thread?: boolean;
  } = {},
) {
  const transport = createWorkerProcessTransport({ capacity: options.capacity });
  const state = workerProcessState(transport);
  const registry = new ExecutableRegistry();
  registry.register("fixture", { module: emptyModule, adapter: "preview1" });
  const contexts = new Map<number, ProcessContext>();
  // The owner enrolls each child in the root's pipe registry; the host fence collects it.
  const pipeRegistry = new PipePublicationRegistry({ wake: state.wake });
  pipeRegistry.registerProcess(state.pid);
  transport.data = { pipeRegistry: pipeRegistry.handle() };
  const supervisor = new ProcessSupervisor({
    registry,
    onError: options.onError,
    quiesce(pid) {
      pipeRegistry.collectProcess(pid);
      return options.quiesce?.(pid);
    },
    launch(context) {
      contexts.set(context.pid, context);
      return (
        options.launch?.(context) ?? {
          terminate() {
            return options.terminate?.();
          },
        }
      );
    },
  });
  supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  });
  options.beforeActivation?.(supervisor);
  const { codec, source } = fakeCodec();
  const messages: WorkerProcessMessage[] = [];
  const revoked: number[] = [];
  const broker = new WorkerProcessBroker({
    supervisor: () => options.activate?.(supervisor) ?? Promise.resolve(supervisor),
    codec,
    quiesce: options.rejectedQuiesce,
  });
  broker.adoptRoot(transport);
  cleanups.push(() => {
    broker.dispose();
    supervisor.dispose();
  });
  // The owner runs on its own thread so these guest clients keep the blocking `spawn`.
  const owner = createOwnerHarness({
    broker,
    root: transport,
    thread: options.thread ?? true,
    onSignalNotice(notice) {
      revoked.push(...notice.fatalPids);
    },
  });
  cleanups.push(() => owner.dispose());
  const channel = await owner.ready();
  const client = (value: WorkerProcessTransport) => {
    const descriptors = new DescriptorTable();
    cleanups.push(() => descriptors.dispose());
    return new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: value,
      descriptors,
      codec,
      postMessage(message) {
        messages.push(structuredClone(message));
      },
      revokeProcess(pid) {
        revoked.push(pid);
      },
      processOwner: channel(value),
    });
  };
  const root = client(transport);
  return {
    transport,
    root,
    broker,
    supervisor,
    contexts,
    messages,
    source,
    client,
    codec,
    revoked,
    owner,
    /** Registers a guest image with the threaded owner. */
    channel,
    /** Settle every committed spawn on the page, then hand the guests' notices to the broker. */
    async flush() {
      await owner.settle();
      while (messages.length) await broker.handle(messages.shift()!);
      broker.pump();
    },
  };
}

test("worker spawn synchronously retains arbitrary bindings across lazy activation and immediate parent close", async () => {
  let activate!: (supervisor: ProcessSupervisor) => void;
  const loading = new Promise<ProcessSupervisor>((resolve) => {
    activate = resolve;
  });
  const f = await fixture({ activate: () => loading });
  const { fd, counts } = f.source(f.root.options.descriptors, "directory");
  const pid = spawnBlocking(f.root, 1, request({ fds: [{ child: 19, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  expect(counts[0]).toBe(1);
  expect(f.root.wait(1, pid)).toBeNull();
  expect(f.contexts.size).toBe(0);
  const admitted = f.flush();
  activate(f.supervisor);
  await admitted;
  await f.supervisor.start(pid);
  expect(f.contexts.get(pid)!.descriptors.get(19)!.resource.kind).toBe("directory");
  const child = f.client(structuredClone(f.broker.get(pid)!));
  child.installBindings();
  expect(child.options.descriptors.get(19)!.rightsBase).toBe(127n);
  expect(child.options.descriptors.get(19)!.description.references).toBe(1);
  child.exit({ kind: "exited", code: 7 });
  expect(f.root.wait(1, pid)).toBeNull();
  await f.flush();
  expect(f.root.wait(1, pid)).toEqual({ kind: "exited", code: 7, status: 7 });
  expect(counts[0]).toBe(0);
  expect(counts[1]).toBe(2);
});

test("the typed Worker field reaches the adapter as an owned copy, and only an object counts", async () => {
  const f = await fixture();
  const worker: Record<string, unknown> = { resourceLimits: {} };
  const thread = spawnBlocking(f.root, 1, request({ worker }));
  worker.resourceLimits = "changed after the synchronous spawn";
  const ordinary = spawnBlocking(f.root, 1, request());
  const malformed = [null, 1, "x", true].map((value) =>
    spawnBlocking(f.root, 1, request({ worker: value as never })),
  );
  await f.flush();
  const started = malformed.concat([thread, ordinary]);
  for (const pid of started) await f.supervisor.start(pid);
  expect(f.contexts.get(thread)!.request.worker).toEqual({ resourceLimits: {} });
  for (const pid of malformed.concat([ordinary]))
    expect(f.contexts.get(pid)!.request).not.toHaveProperty("worker");
});

test("spawned pipe writers survive parent exit before the child worker starts", async () => {
  const transport = createWorkerProcessTransport({ capacity: 16 });
  // The root's pipes attach on the page, the way a page-held root's do.
  const pipes = new WorkerPipeHost({ transport, notice: (handle) => owner.attachNotice(handle) });
  transport.data = { pipeRegistry: pipes.registry.handle() };
  // Launch payloads stay with the owner harness: the child worker never starts here.
  const owner = createOwnerCommits(transport);
  cleanups.push(() => owner.dispose());
  const [reader, writer] = pipes.createPipe();
  const rootDescriptors = new DescriptorTable();
  const readFd = rootDescriptors.open(reader, 1n, 1n),
    writeFd = rootDescriptors.open(writer, 1n, 1n);
  const codec = createWorkerPipeCodec();
  const root = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors: rootDescriptors,
    codec,
    postMessage() {},
    processOwner: owner.channel(transport),
  });
  try {
    // The root launches a leader, which is the parent whose worker will exit before its child
    // starts. The root reader remains alive as an observer of the leader's inherited writer.
    const leaderPid = await publishHostSpawn(
      root,
      1,
      request({ job: -1, fds: [{ child: 1, parent: writeFd }] }),
    );
    const leaderTransport = await owner.launched(leaderPid);
    const leaderDescriptors = new DescriptorTable();
    try {
      const leader = new WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport: leaderTransport,
        descriptors: leaderDescriptors,
        codec,
        postMessage() {},
        processOwner: owner.channel(leaderTransport),
      });
      leader.installBindings();
      rootDescriptors.close(writeFd);
      const childPid = await publishHostSpawn(
        leader,
        leaderPid,
        request({ job: workerProcessState(leaderTransport).job, fds: [{ child: 1, parent: 1 }] }),
      );
      expect(childPid).toBeGreaterThan(leaderPid);
      // Parent exit closes its descriptor only after spawn returned; the owner already gave the
      // child its own writer reference, so the observer must see AGAIN rather than early EOF.
      leaderDescriptors.dispose();
      const pending = new Uint8Array(1);
      expect(reader.tryRead([pending])).toBe(-6);
      const childTransport = await owner.launched(childPid);
      const childDescriptors = new DescriptorTable();
      try {
        expect(workerProcessState(childTransport).pid).toBe(childPid);
        installWorkerBindings(childTransport, childDescriptors, codec);
        childDescriptors.close(1);
      } finally {
        childDescriptors.dispose();
      }
      expect(reader.tryRead([pending])).toBe(0);
    } finally {
      leaderDescriptors.dispose();
    }
  } finally {
    rootDescriptors.close(readFd);
    rootDescriptors.dispose();
  }
});

test("worker spawn validates both fd bindings within the signed WASM success range before exporting", async () => {
  const f = await fixture();
  const table = f.root.options.descriptors;
  const { fd, counts } = f.source(table);
  for (const invalid of [0x80000000, 0xffffffff, -1, 1.5, NaN]) {
    for (const binding of [
      { child: invalid, parent: fd },
      { child: 3, parent: invalid },
    ]) {
      let error: unknown;
      try {
        spawnBlocking(f.root, 1, request({ fds: [binding] }));
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ name: "ProcessError", errno: 28 });
      expect(counts[0]).toBe(1);
      expect(f.messages.length).toBe(0);
    }
  }
  table.inherit(0x7fffffff, table.get(fd)!);
  const pid = spawnBlocking(
    f.root,
    1,
    request({ fds: [{ child: 0x7fffffff, parent: 0x7fffffff }] }),
  );
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.installBindings();
  const duplicate = child.options.descriptors.dup(0x7fffffff);
  expect(duplicate).toBeGreaterThanOrEqual(0);
  expect(duplicate).toBeLessThanOrEqual(0x7fffffff);
  expect(child.options.descriptors.get(duplicate)!.description).toBe(
    child.options.descriptors.get(0x7fffffff)!.description,
  );
});

test("duplicate inherited bindings share one exported lifetime and one child description", async () => {
  const f = await fixture();
  const { fd, counts } = f.source(f.root.options.descriptors);
  const alias = f.root.options.descriptors.dup(fd);
  const pid = spawnBlocking(
    f.root,
    1,
    request({
      fds: [
        { child: 4, parent: fd },
        { child: 77, parent: alias },
      ],
    }),
  );
  await f.owner.settle();
  expect(f.owner.transport(pid).resources.length).toBe(1);
  f.root.options.descriptors.close(fd);
  f.root.options.descriptors.close(alias);
  expect(counts[0]).toBe(1);
  await f.flush();
  await f.supervisor.start(pid);
  const child = f.client(structuredClone(f.broker.get(pid)!));
  child.installBindings();
  const table = child.options.descriptors;
  expect(table.get(4)!.description).toBe(table.get(77)!.description);
  table.close(4);
  expect(counts[0]).toBe(1);
  table.close(77);
  expect(counts[0]).toBe(0);
  child.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(counts[1]).toBe(2);
});

const terminalStream: Stream = {
  kind: "terminal",
  read: () => 0,
  write: () => 0,
  readiness: () => ({ readable: false, writable: true, hangup: false }),
};

/** Stages inherited fds 17 and 31, whose second resource token is `"reject"`. */
function stageRejectedBindings(transport: WorkerProcessTransport): void {
  transport.bindings = [
    { fd: 17, reference: 0, rightsBase: 1n, rightsInheriting: 0n },
    { fd: 31, reference: 1, rightsBase: 1n, rightsInheriting: 0n },
  ];
  transport.resources = ["retained", "reject"];
}

/** Staged bindings whose `"reject"` import throws `thrown`; each imported lifetime counts a release. */
function rejectingBindingsFixture(thrown: unknown, releaseFailure?: Error) {
  const transport = createWorkerProcessTransport();
  stageRejectedBindings(transport);
  const stats = { releases: 0 };
  const codec: WorkerDescriptorCodec = {
    import(token) {
      if (token === "reject") throw thrown;
      return new OpenDescription(terminalStream, () => {
        stats.releases++;
        if (releaseFailure) throw releaseFailure;
      });
    },
    export() {
      throw new Error("unexpected export");
    },
    discard() {},
  };
  return { transport, codec, stats };
}

test("partial inherited binding import rolls back descriptors and releases each imported lifetime once", () => {
  const { transport, codec, stats } = rejectingBindingsFixture(new TypeError("binding rejected"));
  const descriptors = new DescriptorTable();
  try {
    expect(() => installWorkerBindings(transport, descriptors, codec)).toThrow(TypeError);
    expect(descriptors.get(17)).toBeUndefined();
    expect(descriptors.get(31)).toBeUndefined();
    expect(stats.releases).toBe(1);
  } finally {
    descriptors.dispose();
  }
});

test("binding rollback preserves complete preopen metadata after a later install fails", () => {
  const transport = createWorkerProcessTransport();
  transport.bindings = [
    { fd: 0, reference: 0, rightsBase: 1n, rightsInheriting: 0n },
    { fd: 31, reference: 1, rightsBase: 1n, rightsInheriting: 0n },
  ];
  transport.resources = ["first", "second"];
  class FailingTable extends DescriptorTable {
    private installs = 0;
    override inherit(fd: number, source: Descriptor): void {
      if (++this.installs === 2) throw new Error("binding install failed");
      super.inherit(fd, source);
    }
  }
  const descriptors = new FailingTable();
  const preopen = { kind: "directory" as const, handle: 1 };
  descriptors.open(preopen, 7n, 9n, undefined, "/");
  let releases = 0;
  const codec: WorkerDescriptorCodec = {
    import() {
      return new OpenDescription(terminalStream, () => {
        releases++;
      });
    },
    export() {
      throw new Error("unexpected export");
    },
    discard() {},
  };
  try {
    expect(() => installWorkerBindings(transport, descriptors, codec)).toThrow(
      "binding install failed",
    );
    expect(descriptors.get(0)?.preopen).toBe("/");
    expect(descriptors.get(0)?.resource).toBe(preopen);
    expect(descriptors.get(31)).toBeUndefined();
    expect(releases).toBe(2);
  } finally {
    descriptors.dispose();
  }
});

test("non-Error binding failures stay typed while cleanup failures remain on descriptor teardown", () => {
  for (const primary of [null, undefined, 0, false]) {
    const { transport, codec, stats } = rejectingBindingsFixture(
      primary,
      new Error("release failed"),
    );
    const descriptors = new DescriptorTable();
    let caught: unknown;
    try {
      installWorkerBindings(transport, descriptors, codec);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(primary);
    expect(descriptors.get(17)).toBeUndefined();
    expect(stats.releases).toBe(1);
    expect(() => descriptors.dispose()).toThrow("release failed");
    expect(() => descriptors.dispose()).not.toThrow();
  }
});

function rejectedTransfer(transport: WorkerProcessTransport) {
  stageRejectedBindings(transport);
  const primary = new ProcessError(2, "binding rejected");
  const releaseFailure = new Error("staged release failed");
  const stats = { releases: 0, rejectedDiscards: 0 };
  const release = () => {
    if (stats.releases) return;
    stats.releases++;
    throw releaseFailure;
  };
  const codec: WorkerDescriptorCodec = {
    import(token) {
      if (token === "reject") throw primary;
      return new OpenDescription(terminalStream, release);
    },
    export() {
      throw new Error("unexpected export");
    },
    discard(token) {
      if (token === "retained") release();
      else stats.rejectedDiscards++;
    },
  };
  return { primary, releaseFailure, stats, codec };
}

test("supervisor failStart reports staged cleanup once and reaches its fence without retrying disposal", async () => {
  const transport = createWorkerProcessTransport(),
    descriptors = new DescriptorTable();
  const failure = rejectedTransfer(transport),
    diagnostics: unknown[] = [];
  let finishFence!: () => void;
  const fence = new Promise<void>((resolve) => {
    finishFence = resolve;
  });
  let fences = 0;
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("must not launch");
    },
    onError(error) {
      diagnostics.push(error);
    },
    quiesce() {
      fences++;
      return fence;
    },
  });
  const pid = supervisor.createRoot({ descriptors });
  try {
    expect(() => installWorkerBindings(transport, descriptors, failure.codec)).toThrow(
      failure.primary,
    );
    supervisor.failStart(pid, failure.primary);
    expect(fences).toBe(1);
    expect(supervisor.get(pid)!.result).toBeNull();
    expect(diagnostics).toHaveLength(1);
    expect((diagnostics[0] as AggregateError).errors[0].errors).toEqual([failure.releaseFailure]);
    expect(() => descriptors.dispose()).not.toThrow();
    supervisor.failStart(pid, failure.primary);
    finishFence();
    await fence;
    expect(supervisor.get(pid)!.result).toEqual({
      kind: "start-failed",
      error: "EACCES",
      code: 13,
      status: null,
    });
    expect(failure.stats.releases).toBe(1);
    expect(diagnostics).toHaveLength(1);
  } finally {
    finishFence();
    await fence;
    supervisor.dispose();
  }
  expect(diagnostics).toHaveLength(1);
});

test("broker import and staged release failures finish admission with typed outcome and one cleanup report", async () => {
  const transport = createWorkerProcessTransport(),
    descriptors = new DescriptorTable();
  const state = workerProcessState(transport),
    diagnostics: unknown[] = [];
  let launches = 0,
    fences = 0;
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      launches++;
      return { terminate() {} };
    },
    onError(error) {
      diagnostics.push(error);
    },
    quiesce() {
      fences++;
    },
  });
  supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  });
  const failure = rejectedTransfer(createWorkerProcessTransport());
  const broker = new WorkerProcessBroker({
    supervisor: () => Promise.resolve(supervisor),
    // The receipt bound the child's resources; the page codec then sees the staged bindings.
    codec: (child) => {
      stageRejectedBindings(child);
      return failure.codec;
    },
  });
  broker.adoptRoot(transport);
  const owner = createOwnerHarness({ broker, root: transport });
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    codec: fakeCodec().codec,
    postMessage() {},
    processOwner: owner.channel(transport),
  });
  try {
    owner.hold();
    const pid = await publishHostSpawn(client, state.pid, request());
    owner.deliver();
    await owner.admitted(pid);
    expect(launches).toBe(0);
    expect(fences).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect((diagnostics[0] as AggregateError).errors[0].errors).toEqual([failure.releaseFailure]);
    expect(failure.stats).toEqual({ releases: 1, rejectedDiscards: 1 });
    expect(client.wait(state.pid, pid)).toEqual({
      kind: "start-failed",
      error: "EACCES",
      code: 13,
      status: null,
    });
  } finally {
    owner.dispose();
    broker.dispose();
    supervisor.dispose();
    descriptors.dispose();
  }
  expect(diagnostics).toHaveLength(1);
});

test("fatal selection freezes resources synchronously but wait stays pending until broker revocation completes", async () => {
  const f = await fixture();
  const { fd } = f.source(f.root.options.descriptors);
  const pid = spawnBlocking(f.root, 1, request({ fds: [{ child: 1, parent: fd }] }));
  await f.flush();
  await f.supervisor.start(pid);
  const state = workerProcessState(f.broker.get(pid)!);
  const before = controlLoad(f.root.wake, 0);
  f.root.kill(pid, 9);
  expect(f.revoked).toEqual([pid]);
  expect(readOutcome(state.signals.outcome)?.status).toBe(137);
  expect(f.root.wait(1, pid)).toBeNull();
  expect(controlLoad(f.root.wake, 0)).toBeGreaterThan(before);
  await f.flush();
  expect(controlLoad(state.confirmed, 0)).toBe(1);
  expect(f.root.wait(1, pid)).toEqual({ kind: "signaled", code: 9, status: 137 });
  expectErrno(() => controlLoad(state.confirmed), 71);
});

test("handled and ignored signals preserve resource authority and share the disposition state", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(pid);
  const child = f.client(f.broker.get(pid)!);
  setSignalDisposition(child.signals.signalState, 15, SignalDisposition.HANDLE);
  f.root.kill(pid, 15);
  expect(f.revoked).toEqual([]);
  expect(controlLoad(child.signals.signalState, 15)).toBe(SignalDisposition.HANDLE | 4);
  setSignalDisposition(child.signals.signalState, 2, SignalDisposition.IGNORE);
  f.root.kill(pid, 2);
  expect(f.revoked).toEqual([]);
  await f.flush();
  expect(f.root.wait(1, pid)).toBeNull();
  child.exit({ kind: "exited", code: 23 });
  await f.flush();
  expect(f.root.wait(1, pid)?.code).toBe(23);
});

test("a kill before lazy activation prevents launch and releases all inherited endpoint refs", async () => {
  const f = await fixture();
  const { fd, counts } = f.source(f.root.options.descriptors);
  const pid = spawnBlocking(f.root, 1, request({ fds: [{ child: 8, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  f.root.kill(pid, 9);
  expect(f.root.wait(1, pid)).toBeNull();
  await f.flush();
  await f.supervisor.start(pid);
  expect(f.contexts.has(pid)).toBe(false);
  expect(f.root.wait(1, pid)?.status).toBe(137);
  expect(counts[0]).toBe(0);
});

test("worker authority permits self and descendants but not sibling processes or unowned jobs", async () => {
  const f = await fixture();
  const a = spawnBlocking(f.root, 1, request()),
    b = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(a)!);
  expect(() => child.kill(b, 9)).toThrow("ancestry");
  expect(() => child.killJob(f.root.jobOf(b), 9)).toThrow("not owned");
  const grandchild = spawnBlocking(child, a, request({ job: child.job }));
  await f.flush();
  expect(child.canSignal(a, grandchild)).toBe(true);
  expect(f.root.canSignal(1, grandchild)).toBe(true);
  f.root.killJob(child.job, 9);
  await f.flush();
  expect(f.revoked).toEqual([a, grandchild]);
  expect(f.root.wait(1, a)?.status).toBe(137);
  expect(f.root.wait(1, b)).toBeNull();
});

test("uncollected zombies retain bounded capacity and keep unique process identities", async () => {
  const f = await fixture({ capacity: 2 });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(pid);
  f.contexts.get(pid)!.exit(0);
  expect(f.root.childExited(1, pid)).toBe(true);
  expectErrno(() => spawnBlocking(f.root, 1, request()), ProcessErrno.AGAIN);
  expect(f.messages.length).toBe(0);
});

test("a failed descriptor description sends nothing to the owner and reserves nothing", async () => {
  const f = await fixture();
  const one = f.source(f.root.options.descriptors),
    two = f.source(f.root.options.descriptors);
  let exports = 0;
  const client = new WorkerProcessClient({
    ...f.root.options,
    describeSpawn: () => ({
      codec: {
        ...f.codec,
        export(source, pid) {
          if (++exports === 2) throw new Error("description failed");
          return f.codec.export(source, pid);
        },
      },
    }),
  });
  expect(() =>
    spawnBlocking(
      client,
      1,
      request({
        fds: [
          { child: 1, parent: one.fd },
          { child: 2, parent: two.fd },
        ],
      }),
    ),
  ).toThrow("description failed");
  await f.owner.settle();
  expect(f.owner.payloads.size).toBe(0);
  expect(directorySlots(f.transport.directory)).toHaveLength(1);
  expect(two.counts[0]).toBe(1);
  expect(f.messages.length).toBe(0);
});

test("spawn adapter data reaches the child and its spawned hook runs only after the owner commits", async () => {
  const f = await fixture();
  const order: string[] = [];
  const client = new WorkerProcessClient({
    ...f.root.options,
    describeSpawn: () => ({
      data: { adapter: "child" },
      spawned() {
        order.push(`spawned:${directorySlots(f.transport.directory).length}`);
      },
    }),
  });
  f.owner.hold();
  const pid = spawnBlocking(client, 1, request());
  // The owner reserved the child row before the guest saw its pid.
  expect(order).toEqual(["spawned:2"]);
  await f.owner.settle();
  expect((await f.owner.launched(pid)).data).toMatchObject({ adapter: "child" });
  expectErrno(() => spawnBlocking(client, 1, request({ job: 999999 })), ProcessErrno.SRCH);
  expect(order).toEqual(["spawned:2"]);
});

test("lazy activation failure releases transferred lifetimes before confirming EIO", async () => {
  const f = await fixture({
    activate: async () => {
      throw new Error("chunk failed");
    },
  });
  const { fd, counts } = f.source(f.root.options.descriptors);
  const pid = spawnBlocking(f.root, 1, request({ fds: [{ child: 17, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  await f.flush();
  expect(counts[0]).toBe(0);
  expect(f.root.wait(1, pid)).toEqual({
    kind: "start-failed",
    code: 5,
    error: "EIO",
    status: null,
  });
});

test("an admitted independent child survives its parent's exit before lazy activation", async () => {
  const f = await fixture();
  const { fd, counts } = f.source(f.root.options.descriptors, "directory");
  const pid = spawnBlocking(f.root, 1, request({ job: -1, fds: [{ child: 11, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  f.supervisor.exit(1, 0);
  await f.flush();
  await f.supervisor.start(pid);
  expect(f.contexts.has(pid)).toBe(true);
  expect(counts[0]).toBe(1);
  f.contexts.get(pid)!.exit(0);
  expect(counts[0]).toBe(0);
});

test("replayed and forged owner requests cannot replace the first child", async () => {
  const f = await fixture();
  const { fd, counts } = f.source(f.root.options.descriptors);
  const channel = f.channel(f.transport);
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    ...f.root.options,
    processOwner: channel,
  });
  const pid = spawnBlocking(client, 1, request({ fds: [{ child: 1, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  await f.flush();
  await f.supervisor.start(pid);
  // The lane is the guest's own memory: it can mark the completed request pending again, or
  // name an id it never published. Each is served as one more request from that guest, as a
  // fresh publication would be; neither may replace the first child or its descriptors.
  const state = new BigInt64Array(channel.lane, 0, 1);
  const words = new Int32Array(channel.lane);
  const first = Number(Atomics.load(state, 0) >> 8n);
  for (const id of [first, 99]) {
    Atomics.store(words, 3, id);
    Atomics.store(state, 0, (BigInt(id) << 8n) | 1n);
    Atomics.add(new Int32Array(channel.doorbell), 0, 1);
    Atomics.notify(new Int32Array(channel.doorbell), 0);
    while ((Atomics.load(state, 0) & 0xffn) !== 3n) await new Promise((r) => setTimeout(r, 1));
    await f.flush();
  }
  expect(f.broker.get(pid)).toBeDefined();
  expect(counts[0]).toBe(1);
  const children = Array.from(f.owner.payloads.keys());
  expect(children).toHaveLength(3);
  expect(new Set(children).size).toBe(3);
  expect(children[0]).toBe(pid);
});

test("an ordinary exit with a signal-shaped code remains ordinary after a late kill", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(pid);
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 143 });
  await f.flush();
  f.root.kill(pid, 9);
  await f.flush();
  expect(f.revoked).toEqual([]);
  expect(f.root.wait(1, pid)).toEqual({ kind: "exited", code: 143, status: 143 });
});

test("worker job wait requires confirmed descendants and retains the directly-reaped leader outcome", async () => {
  const f = await fixture();
  const leaderPid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const leader = f.client(f.broker.get(leaderPid)!);
  const descendantPid = spawnBlocking(leader, leaderPid, request({ job: leader.job }));
  await f.flush();
  const descendant = f.client(f.broker.get(descendantPid)!);
  leader.exit({ kind: "exited", code: 23 });
  expect(f.root.jobEmpty(1, leader.job)).toBe(false);
  expect(f.root.waitJob(1, leader.job)).toBeNull();
  await f.flush();
  expect(f.supervisor.reap(1, leaderPid)?.code).toBe(23);
  expect(f.root.jobEmpty(1, leader.job)).toBe(false);
  descendant.exit({ kind: "exited", code: 7 });
  expect(f.root.waitJob(1, leader.job)).toBeNull();
  await f.flush();
  expect(f.root.jobEmpty(1, leader.job)).toBe(true);
  expect(f.root.jobEmpty(1, leader.job)).toBe(true);
  expect(f.root.waitJob(1, leader.job)).toEqual({ kind: "exited", code: 23, status: 23 });
  expectErrno(() => f.root.waitJob(1, leader.job), 12);
  expectErrno(() => f.root.jobEmpty(1, leader.job), 12);
  expectErrno(() => f.root.wait(1, leaderPid), 12);
  expectErrno(() => f.root.jobOf(descendantPid), 71);
  expectErrno(() => f.root.kill(leaderPid, 9), 71);
  await f.flush();
  expect(f.supervisor.get(descendantPid)).toBeUndefined();
  expect(f.broker.get(leaderPid)).toBeUndefined();
  expect(f.broker.get(descendantPid)).toBeUndefined();
});

test("pump skips a shared job collected after listing and before its lifetime load", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.jobEmpty(1, child.job)).toBe(true);
  expect(f.supervisor.job(child.job)).toBeDefined();
  // Another worker's wait consumes the job after pump() listed it but before pump()
  // reads its lifetime word. pump() looks up the host job record in between.
  const lookup = f.supervisor.job.bind(f.supervisor);
  let collected: ReturnType<typeof f.root.waitJob> | undefined;
  f.supervisor.job = (id: number) => {
    if (id === child.job && collected === undefined) collected = f.root.waitJob(1, child.job);
    return lookup(id);
  };
  expect(() => f.broker.pump()).not.toThrow();
  f.supervisor.job = lookup;
  expect(collected?.status).toBe(0);
  expect(findDirectoryJob(f.transport.directory, child.job)).toBeUndefined();
  // The consumed job still retires on the host; nothing it owned is dropped early.
  await f.flush();
  f.broker.pump();
  expect(f.supervisor.job(child.job)).toBeUndefined();
  expect(f.supervisor.get(pid)).toBeUndefined();
  expect(f.broker.get(pid)).toBeUndefined();
});

test("worker process and job completion both await the host-work fence", async () => {
  let finish!: () => void;
  const fence = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture({ quiesce: () => fence });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 0 });
  await f.flush();
  const state = workerProcessState(f.broker.get(pid)!);
  expect(f.root.wait(1, pid)).toBeNull();
  expect(controlLoad(state.confirmed, 0)).toBe(0);
  expect(controlLoad(state.jobConfirmed, 0)).toBe(0);
  expect(f.root.waitJob(1, child.job)).toBeNull();
  const before = controlLoad(f.root.wake, 0);
  finish();
  await fence;
  await Promise.resolve();
  expect(controlLoad(f.root.wake, 0)).toBeGreaterThan(before);
  expect(controlLoad(state.confirmed, 0)).toBe(1);
  expect(f.root.wait(1, pid)?.status).toBe(0);
  expectErrno(() => controlLoad(state.confirmed), 71);
  expect(f.root.jobEmpty(1, child.job)).toBe(true);
  expect(f.root.waitJob(1, child.job)?.status).toBe(0);
  await f.flush();
});

test("rejected worker admissions fence host work before publishing safe job completion", async () => {
  let finish!: () => void, began!: () => void;
  const fence = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const f = await fixture({
    activate: async () => {
      throw new Error("chunk failed");
    },
    rejectedQuiesce: () => {
      began();
      return fence;
    },
  });
  const pid = spawnBlocking(f.root, 1, request());
  const pending = f.flush();
  await started;
  expect(f.root.wait(1, pid)).toBeNull();
  const job = f.root.jobOf(pid);
  expect(f.root.jobEmpty(1, job)).toBe(false);
  finish();
  await pending;
  expect(f.root.wait(1, pid)).toMatchObject({ kind: "start-failed", error: "EIO", status: null });
  expect(f.root.jobEmpty(1, job)).toBe(true);
});

test("worker job wait has retained owner ancestry and rejects siblings and unknown jobs", async () => {
  const f = await fixture();
  const ownerPid = spawnBlocking(f.root, 1, request()),
    siblingPid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const owner = f.client(f.broker.get(ownerPid)!),
    sibling = f.client(f.broker.get(siblingPid)!);
  const memberPid = spawnBlocking(owner, ownerPid, request());
  await f.flush();
  const member = f.client(f.broker.get(memberPid)!);
  owner.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.waitJob(1, owner.job)?.status).toBe(0);
  await f.flush();
  expectErrno(() => f.root.jobOf(ownerPid), 71);
  expect(f.root.canSignal(1, memberPid)).toBe(true);
  expect(f.root.jobEmpty(1, member.job)).toBe(false);
  expectErrno(() => sibling.waitJob(siblingPid, member.job), 63);
  expectErrno(() => f.root.waitJob(siblingPid, member.job), 63);
  expectErrno(() => f.root.waitJob(1, 999999), 71);
  member.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.waitJob(1, member.job)?.status).toBe(0);
  await f.flush();
  expect(f.supervisor.get(memberPid)).toBeUndefined();
});

test("queued worker reap notices retain authority after their caller is itself reaped", async () => {
  const f = await fixture();
  const ownerPid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const owner = f.client(f.broker.get(ownerPid)!);
  const childPid = spawnBlocking(owner, ownerPid, request());
  await f.flush();
  const child = f.client(f.broker.get(childPid)!);
  child.exit({ kind: "exited", code: 8 });
  await f.flush();
  expect(owner.waitJob(ownerPid, child.job)?.status).toBe(8);
  const delayed = f.messages.shift()!;
  owner.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.waitJob(1, owner.job)?.status).toBe(0);
  await f.flush();
  expect(f.supervisor.get(ownerPid)).toBeUndefined();
  expect(f.supervisor.get(childPid)).toBeUndefined();
  await f.broker.handle(delayed, ownerPid);
  expect(f.supervisor.get(childPid)).toBeUndefined();
  expect(f.broker.get(childPid)).toBeUndefined();
});

test("reaping one job keeps another directly reaped process collectable by its own notice", async () => {
  const f = await fixture();
  const reapedPid = spawnBlocking(f.root, 1, request()),
    claimedPid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const reaped = f.client(f.broker.get(reapedPid)!),
    claimed = f.client(f.broker.get(claimedPid)!);
  reaped.exit({ kind: "exited", code: 0 });
  claimed.exit({ kind: "exited", code: 0 });
  await f.flush();
  // The process notice is handled while the other job's guest claim is still unacknowledged.
  expect(f.root.wait(1, reapedPid)?.status).toBe(0);
  expect(f.root.waitJob(1, claimed.job)?.status).toBe(0);
  await f.flush();
  expect(f.supervisor.get(reapedPid)).toBeUndefined();
  expect(f.supervisor.get(claimedPid)).toBeUndefined();
  expect(f.broker.get(reapedPid)).toBeUndefined();
});

test("accepted separate-job spawns keep their descriptors after the parent job is reaped", async () => {
  const f = await fixture();
  const ownerPid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const owner = f.client(f.broker.get(ownerPid)!);
  const { fd, counts } = f.source(owner.options.descriptors, "directory");
  f.owner.hold();
  const childPid = spawnBlocking(
    owner,
    ownerPid,
    request({ job: -1, fds: [{ child: 19, parent: fd }] }),
  );
  owner.options.descriptors.close(fd);
  owner.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.waitJob(1, owner.job)?.status).toBe(0);
  await f.flush();
  expect(f.broker.get(ownerPid)).toBeUndefined();
  expect(f.broker.getIdentity(ownerPid)).toBeUndefined();
  f.owner.deliver();
  await f.owner.admitted(childPid);
  await f.supervisor.start(childPid);
  expect(f.contexts.get(childPid)!.descriptors.get(19)!.resource.kind).toBe("directory");
  expect(counts[0]).toBe(1);
  const child = f.client(f.broker.get(childPid)!);
  child.exit({ kind: "exited", code: 0 });
  await f.flush();
  expect(f.root.waitJob(1, child.job)?.status).toBe(0);
  await f.flush();
  expect(counts[0]).toBe(0);
});

test("worker job membership cannot reopen safely completed or reaped jobs", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 0 });
  // Selected outcomes alone do not seal a job: cleanup is still pending.
  f.owner.hold();
  const joined = spawnBlocking(f.root, 1, request({ job: child.job }));
  await f.broker.handle(f.messages.shift()!);
  // The host has not received the accepted join yet; its shared-directory guard
  // must prevent a direct host waiter from reaping the incomplete job.
  expect(f.supervisor.waitJob(1, child.job)).toBeNull();
  f.owner.deliver();
  await f.flush();
  const member = f.client(f.broker.get(joined)!);
  expect(f.root.jobEmpty(1, child.job)).toBe(false);
  member.exit({ kind: "exited", code: 0 });
  await f.flush();
  expectErrno(() => spawnBlocking(f.root, 1, request({ job: child.job })), 12);
  expect(f.root.waitJob(1, child.job)?.status).toBe(0);
  expectErrno(() => spawnBlocking(f.root, 1, request({ job: child.job })), 12);
  await f.flush();
});

test("an owner refusal on directory exhaustion leaves the joined job's membership unchanged", async () => {
  const f = await fixture({ capacity: 1 });
  expectErrno(() => spawnBlocking(f.root, 1, request({ job: f.root.job })), 6);
  await f.owner.settle();
  expect(f.owner.payloads.size).toBe(0);
  expect(directorySlots(f.transport.directory)).toHaveLength(1);
  expect(controlLoad(workerProcessState(f.transport).jobPending, 0)).toBe(1);
});

test("failed leader imports retain host leader identity and outcome for queued job members", async () => {
  const f = await fixture();
  const { fd } = f.source(f.root.options.descriptors, "directory");
  const leaderPid = spawnBlocking(f.root, 1, request({ fds: [{ child: 19, parent: fd }] }));
  const job = f.root.jobOf(leaderPid);
  const joinedPid = spawnBlocking(f.root, 1, request({ job }));
  const original = f.codec.import;
  let imports = 0;
  f.codec.import = (token, pid) => {
    if (++imports === 1) throw new Error("import failed");
    return original(token, pid);
  };
  await f.flush();
  expect(f.supervisor.get(leaderPid)?.result).toMatchObject({
    kind: "start-failed",
    error: "EIO",
    status: null,
  });
  expect(f.root.jobEmpty(1, job)).toBe(false);
  await f.flush();
  const joined = f.client(f.broker.get(joinedPid)!);
  joined.exit({ kind: "exited", code: 7 });
  await f.flush();
  expect(f.root.waitJob(1, job)).toMatchObject({
    kind: "start-failed",
    error: "EIO",
    status: null,
  });
  await f.flush();
  expect(f.supervisor.get(joinedPid)).toBeUndefined();
});

test("guest job claims exclude host consumers until the broker acknowledges them", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 8 });
  await f.flush();
  expect(f.root.waitJob(1, child.job)?.status).toBe(8);
  expectErrno(() => f.supervisor.waitJob(1, child.job), 12);
  expectErrno(() => f.supervisor.jobEmpty(1, child.job), 12);
  expect(f.supervisor.get(pid)).toBeDefined();
  await f.flush();
  expect(f.supervisor.get(pid)).toBeUndefined();
  expectErrno(() => f.supervisor.waitJob(1, child.job), 12);
});

test("guest claims racing after host readiness win before host metadata is consumed", async () => {
  let race: (() => void) | undefined;
  const f = await fixture({
    beforeActivation(supervisor) {
      supervisor.registerJobReapClaim(() => {
        const claim = race;
        race = undefined;
        claim?.();
        return true;
      });
    },
  });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 8 });
  await f.flush();
  let status: number | null | undefined;
  race = () => {
    status = f.root.waitJob(1, child.job)?.status;
  };
  expectErrno(() => f.supervisor.waitJob(1, child.job), 12);
  expect(status).toBe(8);
  expect(f.supervisor.get(pid)).toBeDefined();
  await f.flush();
  expect(f.supervisor.get(pid)).toBeUndefined();
});

test("host job reap tombstones worker-visible processes synchronously", async () => {
  const f = await fixture();
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const child = f.client(f.broker.get(pid)!);
  child.exit({ kind: "exited", code: 0 });
  await f.flush();
  f.supervisor.registerJobReapClaim(() => {
    // This hook runs after the broker claim but before host metadata deletion.
    expectErrno(() => f.root.waitJob(1, child.job), 12);
    return true;
  });
  expect(f.supervisor.waitJob(1, child.job)?.status).toBe(0);
  expectErrno(() => f.root.waitJob(1, child.job), 12);
  expectErrno(() => f.root.jobOf(pid), 71);
  expect(f.broker.get(pid)).toBeUndefined();
  expect(f.broker.getIdentity(pid)).toBeUndefined();
});

test("failed synchronous worker transfers release inaccessible process and job reservations", async () => {
  const f = await fixture();
  const { fd } = f.source(f.root.options.descriptors);
  const client = new WorkerProcessClient({
    ...f.root.options,
    codec: {
      ...f.codec,
      export() {
        throw new Error("transfer failed");
      },
    },
  });
  for (let cycle = 0; cycle < 12; cycle++) {
    expect(() => spawnBlocking(client, 1, request({ fds: [{ child: 1, parent: fd }] }))).toThrow(
      "transfer failed",
    );
    expect(directorySlots(f.transport.directory)).toEqual([0]);
    expect(directoryJobs(f.transport.directory).length).toBe(1);
    expectErrno(() => f.root.wait(1, cycle + 2), 12);
  }
  expect(f.messages.length).toBe(0);
  await f.flush();
});

test("shared job leader, owner and foreground survive reordered successful admissions", async () => {
  for (const selection of [0, -1]) {
    const f = await fixture();
    const ownerPid = spawnBlocking(f.root, 1, request({ job: -1 }));
    await f.flush();
    const owner = f.client(f.broker.get(ownerPid)!);
    f.owner.hold();
    const leaderPid = spawnBlocking(owner, ownerPid, request({ job: selection }));
    const job = owner.jobOf(leaderPid);
    const memberPid = spawnBlocking(f.root, 1, request({ job }));
    await f.owner.settle();
    f.owner.deliverOne(memberPid);
    await f.owner.admitted(memberPid);
    expect(f.supervisor.job(job)).toMatchObject({
      ownerPid,
      leaderPid,
      foreground: selection === 0,
      leaderResult: null,
    });
    expect(f.supervisor.canWaitJob(ownerPid, job)).toBe(true);
    const member = f.client(f.broker.get(memberPid)!);
    member.exit({ kind: "exited", code: 19 });
    await f.flush();
    expect(f.supervisor.waitJob(ownerPid, job)).toBeNull();
    expect(f.supervisor.job(job)?.leaderResult).toBeNull();
    f.owner.deliver();
    await f.owner.admitted(leaderPid);
    const leader = f.client(f.broker.get(leaderPid)!);
    leader.exit({ kind: "exited", code: 4 });
    await f.flush();
    expect(f.supervisor.waitJob(ownerPid, job)).toEqual({ kind: "exited", code: 4, status: 4 });
    expectErrno(() => f.root.waitJob(1, job), 12);
  }
});

test("broker disposal preserves safe confirmation after listener cleanup without awaiting physical termination", async () => {
  let finishFence!: () => void, finishTermination!: () => void;
  const fence = new Promise<void>((resolve) => {
    finishFence = resolve;
  });
  const termination = new Promise<void>((resolve) => {
    finishTermination = resolve;
  });
  let terminationStarted = false,
    physicallyTerminated = false;
  const f = await fixture({
    quiesce: () => fence,
    terminate() {
      terminationStarted = true;
      return termination.then(() => {
        physicallyTerminated = true;
      });
    },
  });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(pid);
  const transport = f.broker.get(pid)!;
  const state = workerProcessState(transport);
  try {
    f.broker.dispose();
    // Embeddings may immediately dispose their supervisor and remove every listener too.
    f.supervisor.dispose();
    expect(terminationStarted).toBe(false);
    expect(physicallyTerminated).toBe(false);
    expect(f.broker.get(pid)).toBeUndefined();
    expect(f.broker.getIdentity(pid)).toBeUndefined();
    expect(controlLoad(state.confirmed, 0)).toBe(0);
    expect(controlLoad(state.jobConfirmed, 0)).toBe(0);
    expect(f.root.wait(1, pid)).toBeNull();
    const before = controlLoad(state.wake, 0);
    finishFence();
    await fence;
    await Promise.resolve();
    expect(terminationStarted).toBe(true);
    expect(physicallyTerminated).toBe(false);
    // Supervisor disposal retires the dead parent's safely fenced orphan row.
    expectErrno(() => controlLoad(state.confirmed), 71);
    expectErrno(() => controlLoad(state.jobConfirmed), 71);
    expect(controlLoad(state.jobPending, 0)).toBe(0);
    expect(controlLoad(state.wake, 0)).toBeGreaterThan(before);
    expectErrno(() => f.root.wait(1, pid), 12);
  } finally {
    finishFence();
    finishTermination();
    await termination;
  }
});

test("broker disposal remains unconfirmed when the host-work fence fails", async () => {
  let failFence!: (error: unknown) => void;
  const fence = new Promise<void>((_resolve, reject) => {
    failFence = reject;
  });
  const f = await fixture({ quiesce: () => fence });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const state = workerProcessState(f.broker.get(pid)!);
  f.broker.dispose();
  f.supervisor.dispose();
  failFence(new Error("fence failed"));
  await fence.catch(() => {});
  await Promise.resolve();
  expect(controlLoad(state.confirmed, 0)).toBe(0);
  expect(controlLoad(state.jobConfirmed, 0)).toBe(0);
  expect(f.root.wait(1, pid)).toBeNull();
  expect(f.broker.getIdentity(pid)).toBeUndefined();
});

test("more than three thousand same-job child lifetimes recycle bounded process slots", async () => {
  const f = await fixture({ capacity: 3 });
  for (let cycle = 0; cycle < 3101; cycle++) {
    const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
    await f.flush();
    f.supervisor.exit(pid, cycle);
    expect(f.root.wait(1, pid)?.code).toBe(cycle);
    await f.flush();
    expect(f.supervisor.get(pid)).toBeUndefined();
    expectErrno(() => f.root.wait(1, pid), 12);
    f.contexts.delete(pid);
    expect(directorySlots(f.transport.directory)).toHaveLength(1);
    expect(directoryJobs(f.transport.directory)).toHaveLength(1);
    expect(Array.from(f.supervisor.table.values())).toHaveLength(1);
    expect(Reflect.get(f.broker, "bindings").size).toBe(1);
  }
}, 60_000);

test("more than three thousand distinct job lifetimes recycle process and job slots", async () => {
  const f = await fixture({ capacity: 3 });
  for (let cycle = 0; cycle < 3101; cycle++) {
    const pid = spawnBlocking(f.root, 1, request());
    const job = f.root.jobOf(pid);
    await f.flush();
    f.supervisor.exit(pid, cycle);
    expect(f.root.waitJob(1, job)?.code).toBe(cycle);
    await f.flush();
    f.contexts.delete(pid);
    expect(directorySlots(f.transport.directory)).toHaveLength(1);
    expect(directoryJobs(f.transport.directory)).toHaveLength(1);
    expect(Array.from(f.supervisor.table.values())).toHaveLength(1);
    expect(f.supervisor.job(job)).toBeUndefined();
    expect(Reflect.get(f.broker, "bindings").size).toBe(1);
  }
}, 60_000);

for (const hostOperation of ["wait", "reap", "childExited", "waitForExit"] as const) {
  test(`host ${hostOperation} rejects shared child collection before the Worker receipt`, async () => {
    const f = await fixture({ capacity: 2 });
    const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
    await f.flush();
    f.supervisor.exit(pid, 7);
    expect(f.root.wait(1, pid)?.code).toBe(7);
    expect(f.supervisor.get(pid)?.result?.code).toBe(7); // Receipt deliberately withheld.
    expectErrno(() => f.supervisor[hostOperation](1, pid), 12);
    expect(f.supervisor.get(pid)).toBeUndefined();
    await f.flush();
    const replacement = spawnBlocking(f.root, 1, request({ job: f.root.job }));
    await f.flush();
    expect(replacement).toBeGreaterThan(pid);
  });
}

test("a host consuming claim rejects a Worker that wins after host observation", async () => {
  const f = await fixture({ capacity: 2 });
  const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  f.supervisor.exit(pid, 8);
  let raced = false;
  const stop = f.supervisor.registerChildAccess((target, consume) => {
    if (target === pid && !consume && !raced) {
      raced = true;
      expect(f.root.wait(1, pid)?.code).toBe(8);
    }
    return true;
  });
  try {
    expectErrno(() => f.supervisor.reap(1, pid), 12);
  } finally {
    stop();
  }
  expect(raced).toBe(true);
});

test("collected process and job controls fail immediately before their slots are reused", async () => {
  const f = await fixture({ capacity: 2 });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const old = workerProcessState(f.broker.get(pid)!);
  f.supervisor.exit(pid, 0);
  expect(f.supervisor.wait(1, pid)?.code).toBe(0);
  for (const word of [
    old.confirmed,
    old.jobConfirmed,
    old.controlParent,
    old.signals.interrupt,
    old.signals.requestedSignal,
    old.signals.signalState,
  ]) {
    expectErrno(() => controlLoad(word), 71);
    expectErrno(() => controlStore(word, 0, 9), 71);
    expectErrno(() => controlCas(word, 0, 0, 9), 71);
    expectErrno(() => controlExchange(word, 0, 9), 71);
    expectErrno(() => controlAdd(word, 0, 1), 71);
    expectErrno(() => controlWait(word, 0, 0, 0), 71);
    expectErrno(() => controlNotify(word), 71);
  }
  expect(controlLoad(old.jobPending)).toBe(0);
  expect(f.supervisor.waitJob(1, old.job)?.code).toBe(0);
  for (const word of [old.jobPending, old.jobControlParent]) {
    expectErrno(() => controlLoad(word), 71);
    expectErrno(() => controlStore(word, 0, 9), 71);
    expectErrno(() => controlWait(word, 0, 0, 0), 71);
    expectErrno(() => controlNotify(word), 71);
  }
});

test("captured signals, outcomes and confirmation cells cannot write a reused process slot", async () => {
  const f = await fixture({ capacity: 2 });
  const oldPid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const oldTransport = f.broker.get(oldPid)!;
  const old = workerProcessState(oldTransport);
  f.supervisor.exit(oldPid, Number.MAX_SAFE_INTEGER);
  const returned = f.supervisor.reap(1, oldPid);
  await f.flush();
  const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const next = workerProcessState(f.broker.get(pid)!);
  expect(next.slot).toBe(old.slot);
  expectErrno(() => controlStore(old.confirmed, 0, 1), 71);
  expectErrno(() => controlStore(old.signals.interrupt, 0, 9), 71);
  expectErrno(() => controlStore(old.signals.requestedSignal, 0, 9), 71);
  expectErrno(
    () => setSignalDisposition(old.signals.signalState, 15, SignalDisposition.HANDLE),
    71,
  );
  expectErrno(() => claimOutcome(old.signals.outcome, { kind: "signaled", code: 9 }), 71);
  expectErrno(() => readOutcome(old.signals.outcome), 71);
  expectErrno(() => workerProcessState(oldTransport), 71);
  expect(readOutcome(next.signals.outcome)).toBeNull();
  expect(controlLoad(next.confirmed)).toBe(0);
  expect(controlLoad(next.signals.interrupt)).toBe(0);
  expect(returned.code).toBe(Number.MAX_SAFE_INTEGER);
});

function readyForCollection(transport: WorkerProcessTransport): void {
  const state = workerProcessState(transport);
  captureNativeReturn(transport)();
  claimOutcome(state.signals.outcome, { kind: "exited", code: 0 });
  controlStore(state.confirmed, 0, 1);
  controlStore(state.jobConfirmed, 0, 1);
  state.jobPending.add(0, -1);
  if (state.pid === state.jobLeaderPid) claimOutcome(state.jobOutcome, { kind: "exited", code: 0 });
}

test("concurrent ancestor collectors help frozen forwarding edges without resurrecting a retired ancestor", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const a = { ...root, ...reserveDirectoryProcess(root, 2, 1, 1, 1, 0) };
  const b = { ...root, ...reserveDirectoryProcess(a, 3, 2, 1, 1, 0) };
  const c = { ...root, ...reserveDirectoryProcess(b, 4, 3, 1, 1, 0) };
  readyForCollection(a);
  readyForCollection(b);
  const edge = workerProcessState(b).controlParent;
  const original = Atomics.compareExchange;
  let raced = false;
  Atomics.compareExchange = ((
    array: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    const previous = original(array, index, expected, replacement);
    if (
      !raced &&
      array.buffer === edge.buffer &&
      array.byteOffset === edge.byteOffset &&
      replacement === packedControl(3, -3)
    ) {
      raced = true;
      collectDirectoryProcess(a);
    }
    return previous;
  }) as typeof Atomics.compareExchange;
  try {
    collectDirectoryProcess(b);
  } finally {
    Atomics.compareExchange = original;
  }
  expect(raced).toBe(true);
  expect(controlLoad(workerProcessState(c).controlParent)).toBe(1);
  expect(directorySlots(root.directory)).toHaveLength(2);
});

test("a job collector completes when an individual collector wins after its slot snapshot", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, 1, 2, 1) };
  const member = {
    ...root,
    ...reserveDirectoryProcess(leader, 3, 2, 2, 1, workerProcessState(leader).jobSlot),
  };
  readyForCollection(leader);
  readyForCollection(member);
  const state = workerProcessState(member);
  const original = Atomics.load;
  let raced = false;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    const value = original(array, index);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      index === 0 &&
      array.byteOffset === state.signals.outcome.byteOffset - 5 * 8 &&
      Number(BigInt.asIntN(32, original(state.jobPending.cells, 0))) === -1
    ) {
      raced = true;
      collectDirectoryProcess(member);
    }
    return value;
  }) as typeof Atomics.load;
  try {
    expect(collectDirectoryJob(root.directory, workerProcessState(leader).jobSlot, 2).code).toBe(0);
  } finally {
    Atomics.load = original;
  }
  expect(raced).toBe(true);
  expect(directorySlots(root.directory)).toHaveLength(1);
  expect(directoryJobs(root.directory)).toHaveLength(1);
});

test("a pending wait resolves its captured immutable result after another collector reuses the slot", async () => {
  const f = await fixture({ capacity: 2 });
  const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const transport = f.broker.get(pid)!;
  const waiting = f.supervisor.waitForExit(1, pid);
  f.supervisor.exit(pid, 47);
  const selected = f.supervisor.reap(1, pid);
  await f.flush();
  const replacement = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const state = workerProcessState(f.broker.get(replacement)!);
  expect(state.slot).toBe(transport.slot);
  expect(await waiting).toEqual({ kind: "exited", code: 47, status: 47 });
  expect(Object.isFrozen(selected)).toBe(true);
  expectErrno(() => f.root.wait(1, pid), 12);
  expectErrno(() => confirmWorkerProcessJob(transport), 71);
  expect(readOutcome(state.signals.outcome)).toBeNull();
  expect(controlLoad(state.confirmed)).toBe(0);
});

test("a pending launch stops only its captured old handle while another slot is used", async () => {
  let finishLaunch!: (handle: ProcessHandle) => void;
  let first = true,
    oldStops = 0,
    newStops = 0;
  let enteredLaunch!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredLaunch = resolve;
  });
  const pending = new Promise<ProcessHandle>((resolve) => {
    finishLaunch = resolve;
  });
  const f = await fixture({
    capacity: 3,
    launch() {
      if (first) {
        first = false;
        enteredLaunch();
        return pending;
      }
      return {
        terminate() {
          newStops++;
        },
      };
    },
  });
  const pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const starting = f.supervisor.start(pid);
  cleanups.push(() =>
    finishLaunch({
      terminate() {
        oldStops++;
      },
    }),
  );
  await entered;
  const context = f.contexts.get(pid)!;
  expect(context).toBeDefined();
  f.supervisor.exit(pid, 8);
  f.supervisor.reap(1, pid);
  const replacement = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  await f.supervisor.start(replacement);
  finishLaunch({
    terminate() {
      oldStops++;
    },
  });
  await starting;
  expect(oldStops).toBe(1);
  expect(newStops).toBe(0);
  context.exit(99);
  expect(readOutcome(workerProcessState(f.broker.get(replacement)!).signals.outcome)).toBeNull();
  expect(f.supervisor.get(replacement)?.result).toBeNull();
});

test("host waits in an early exit observer return before native capacity is reusable", async () => {
  let pid = 0,
    replacement = 0;
  const f = await fixture({
    capacity: 2,
    beforeActivation(supervisor) {
      supervisor.onChildExit((event) => {
        if (event.pid !== pid) return;
        expect(supervisor.wait(1, pid)?.code).toBe(21);
        expectErrno(
          () => spawnBlocking(f.root, 1, request({ job: f.root.job })),
          ProcessErrno.AGAIN,
        );
      });
    },
  });
  pid = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  const waiting = f.supervisor.waitForExit(1, pid);
  f.supervisor.exit(pid, 21);
  expect(await waiting).toEqual({ kind: "exited", code: 21, status: 21 });
  expect(f.broker.get(pid)).toBeUndefined();
  await f.flush();
  replacement = spawnBlocking(f.root, 1, request({ job: f.root.job }));
  expect(replacement).toBeGreaterThan(pid);
  await f.flush();
  expect(directorySlots(f.transport.directory)).toHaveLength(2);
});

test("numeric admitted identities cannot reuse collected rows but captured out-of-order admissions remain valid", async () => {
  const f = await fixture({ capacity: 3 });
  f.owner.hold();
  const earlier = spawnBlocking(f.root, 1, request());
  const later = spawnBlocking(f.root, 1, request());
  await f.owner.settle();
  const earlierJob = workerProcessState(f.owner.transport(earlier)).job;
  f.owner.deliverOne(later);
  await f.owner.admitted(later);
  await f.flush();
  const oldTransport = f.broker.get(later)!;
  const old = workerProcessState(oldTransport);
  f.supervisor.exit(later, 0);
  const oldJob = old.job;
  expect(f.root.waitJob(1, oldJob)?.code).toBe(0);
  await f.flush();
  expect(() =>
    f.supervisor.reserveAdmittedSpawn(1, request({ job: f.root.job }), {
      processIdentity: old.processIdentity,
      pid: later,
      job: f.root.job,
    }),
  ).toThrow();
  expect(() =>
    f.supervisor.reserveAdmittedSpawn(1, request({ job: f.root.job }), {
      processIdentity: old.processIdentity,
      pid: later,
      job: f.root.job,
      outcome: old.signals.outcome,
    }),
  ).toThrow();
  expect(() => f.supervisor.createRoot({ pid: later, outcome: old.signals.outcome })).toThrow();
  expect(() => f.supervisor.table.createJob(1, true, oldJob)).toThrow();
  f.owner.deliver();
  await f.owner.admitted(earlier);
  expect(f.supervisor.get(earlier)?.job).toBe(earlierJob);
  expect(earlier).toBeLessThan(later);
  expect(earlierJob).toBeLessThan(oldJob);
});

for (const stopAt of ["seal", "job-retiring", "member-retiring", "member-freed"] as const) {
  test(`another host pump completes job retirement after collector stops at ${stopAt}`, async () => {
    const f = await fixture({ capacity: 4 });
    const leader = spawnBlocking(f.root, 1, request());
    await f.flush();
    const leaderTransport = f.broker.get(leader)!,
      client = f.client(leaderTransport);
    const member = spawnBlocking(client, leader, request({ job: client.job }));
    await f.flush();
    const memberClient = f.client(f.broker.get(member)!);
    const descendant = spawnBlocking(memberClient, member, request({ job: -1 }));
    await f.flush();
    f.supervisor.exit(member, 2);
    f.supervisor.exit(leader, 9);
    const group = directoryJob(f.transport.directory, workerProcessState(leaderTransport).jobSlot);
    const original = Atomics.compareExchange;
    const stopped = new Error("collector terminated");
    let interrupted = false;
    const identityOffset = workerProcessState(leaderTransport).signals.outcome.byteOffset - 5 * 8;
    const groupOffset = group.outcome.byteOffset - 3 * 8;
    Atomics.compareExchange = ((
      array: BigInt64Array,
      index: number,
      expected: bigint,
      replacement: bigint,
    ) => {
      const value = original(array, index, expected, replacement);
      if (
        !interrupted &&
        array instanceof BigInt64Array &&
        array.buffer === f.transport.directory &&
        index === 0 &&
        ((stopAt === "seal" &&
          array.byteOffset === group.pending.byteOffset &&
          replacement === packedControl(group.id, -1)) ||
          (stopAt === "job-retiring" &&
            array.byteOffset === groupOffset &&
            replacement === packedControl(group.id, 3)) ||
          (stopAt === "member-retiring" &&
            array.byteOffset === identityOffset &&
            replacement === packedControl(leader, 3)) ||
          (stopAt === "member-freed" &&
            array.byteOffset === identityOffset &&
            expected === packedControl(leader, 4) &&
            replacement === 0n))
      ) {
        interrupted = true;
        throw stopped;
      }
      return value;
    }) as typeof Atomics.compareExchange;
    try {
      expect(() => collectDirectoryJob(f.transport.directory, group.slot, group.id)).toThrow(
        stopped,
      );
    } finally {
      Atomics.compareExchange = original;
    }
    expect(interrupted).toBe(true);
    f.broker.pump(); // No consuming worker receipt was ever posted.
    expect(f.supervisor.job(group.id)).toBeUndefined();
    expect(f.broker.get(leader)).toBeUndefined();
    expect(f.broker.get(member)).toBeUndefined();
    expect(directorySlots(f.transport.directory)).toHaveLength(2);
    expect(directoryJobs(f.transport.directory)).toHaveLength(2);
    expect(f.root.canSignal(1, descendant)).toBe(true);
    f.root.killJob(f.root.jobOf(descendant), 9);
    await f.flush();
    // The independent descendant job remains separately consumable after its parent job.
    const remaining = Array.from(directoryGroups(f.transport.directory)).find(
      (candidate) => candidate.id !== f.root.job,
    )!;
    expect(f.root.waitJob(1, remaining.id)?.status).toBe(137);
    await f.flush();
    expect(directorySlots(f.transport.directory)).toEqual([0]);
  });
}

test("host metadata reconciles a consumed job without the worker's final reap notification", async () => {
  const f = await fixture({ capacity: 2 });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const job = f.root.jobOf(pid);
  f.supervisor.exit(pid, 18);
  const silent = new WorkerProcessClient({ ...f.root.options, postMessage() {} });
  expect(silent.waitJob(1, job)?.code).toBe(18);
  expect(f.supervisor.job(job)).toBeDefined();
  f.broker.pump();
  expect(f.supervisor.job(job)).toBeUndefined();
  expect(f.broker.get(pid)).toBeUndefined();
  expect(Array.from(f.supervisor.table.values())).toHaveLength(1);
  const next = spawnBlocking(f.root, 1, request());
  await f.flush();
  expect(next).toBeGreaterThan(pid);
});

test("captured directory enumeration skips an unrelated process collected during its identity read", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const old = { ...root, ...reserveDirectoryProcess(root, 2, 1, 1, 1, 0) };
  const live = { ...root, ...reserveDirectoryProcess(root, 3, 1, 1, 1, 0) };
  readyForCollection(old);
  const oldOffset = workerProcessState(old).signals.outcome.byteOffset - 5 * 8;
  const original = Atomics.load;
  let raced = false;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    const value = original(array, index);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      array.buffer === root.directory &&
      array.byteOffset === oldOffset &&
      index === 0
    ) {
      raced = true;
      collectDirectoryProcess(old);
    }
    return value;
  }) as typeof Atomics.load;
  try {
    expect(Array.from(directoryProcesses(root.directory), (state) => state.pid)).toEqual([
      1,
      live.pid,
    ]);
  } finally {
    Atomics.load = original;
  }
  expect(raced).toBe(true);
});

test("job lookup skips a different job collected during its captured header read", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const old = { ...root, ...reserveDirectoryProcess(root, 2, 1, 2, 1) };
  const live = { ...root, ...reserveDirectoryProcess(root, 3, 1, 3, 1) };
  readyForCollection(old);
  const state = workerProcessState(old),
    header = state.jobOutcome.byteOffset - 3 * 8;
  const original = Atomics.load;
  let raced = false;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    const value = original(array, index);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      array.buffer === root.directory &&
      array.byteOffset + index * 8 === header
    ) {
      raced = true;
      collectDirectoryJob(root.directory, state.jobSlot, state.job);
    }
    return value;
  }) as typeof Atomics.load;
  try {
    expect(findDirectoryJob(root.directory, 3)?.leaderPid).toBe(live.pid);
  } finally {
    Atomics.load = original;
  }
  expect(raced).toBe(true);
});

test("process and job authorization follow a retiring ancestor before its forwarding scan", async () => {
  const f = await fixture({ capacity: 3 });
  const parent = spawnBlocking(f.root, 1, request());
  await f.flush();
  const parentTransport = f.broker.get(parent)!,
    client = f.client(parentTransport);
  const child = spawnBlocking(client, parent, request({ job: -1 }));
  await f.flush();
  const job = f.root.jobOf(child);
  f.supervisor.exit(parent, 0);
  const original = Atomics.compareExchange;
  let raced = false;
  const identity = workerProcessState(parentTransport).signals.outcome.byteOffset - 5 * 8;
  Atomics.compareExchange = ((
    array: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    const previous = original(array, index, expected, replacement);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      array.buffer.byteLength === f.transport.directory.byteLength &&
      array.byteOffset === identity &&
      replacement === packedControl(parent, 3)
    ) {
      raced = true;
      expect(f.root.canSignal(1, child)).toBe(true);
      expect(f.root.jobEmpty(1, job)).toBe(false);
      expect(f.root.canSignalJob(1, job)).toBe(true);
    }
    return previous;
  }) as typeof Atomics.compareExchange;
  try {
    f.supervisor.reap(1, parent);
  } finally {
    Atomics.compareExchange = original;
  }
  expect(raced).toBe(true);
  f.root.killJob(job, 9);
  await f.flush();
  expect(f.root.waitJob(1, job)?.status).toBe(137);
  await f.flush();
});

test("collecting a captured completed member cannot interrupt signal delivery to live job members", async () => {
  const f = await fixture({ capacity: 3, thread: false });
  const old = await publishHostSpawn(f.root, 1, request({ job: f.root.job }));
  const live = await publishHostSpawn(f.root, 1, request({ job: f.root.job }));
  await f.flush();
  f.supervisor.exit(old, 4);
  const original = OutcomeCell.prototype.check;
  let raced = false;
  OutcomeCell.prototype.check = function (this: OutcomeCell) {
    if (!raced && this.pid === old) {
      raced = true;
      f.supervisor.reap(1, old);
    }
    return original.call(this);
  };
  try {
    await f.root.killJobAsync(f.root.job, 15);
  } finally {
    OutcomeCell.prototype.check = original;
  }
  expect(raced).toBe(true);
  expect(readOutcome(workerProcessState(f.broker.get(live)!).signals.outcome)?.status).toBe(143);
});

test("large job retirement forwards the whole group with linear directory reads", () => {
  const root = createWorkerProcessTransport({ capacity: 258 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, 1, 2, 1) };
  const jobSlot = workerProcessState(leader).jobSlot;
  const members = [leader];
  for (let pid = 3; pid <= 257; pid++)
    members.push({ ...root, ...reserveDirectoryProcess(leader, pid, 2, 2, 1, jobSlot) });
  const orphan = {
    ...root,
    ...reserveDirectoryProcess(members[members.length - 1]!, 258, 257, 3, 257),
  };
  for (const member of members) readyForCollection(member);
  const original = Atomics.load;
  let reads = 0;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    reads++;
    return original(array, index);
  }) as typeof Atomics.load;
  try {
    expect(collectDirectoryJob(root.directory, jobSlot, 2)?.code).toBe(0);
  } finally {
    Atomics.load = original;
  }
  expect(reads).toBeLessThan(258 * 50);
  expect(directorySlots(root.directory)).toHaveLength(2);
  expect(controlLoad(workerProcessState(orphan).controlParent)).toBe(1);
});

test("job recovery after partial freeing preserves internal-chain forwarding destinations", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  const leader = { ...root, ...reserveDirectoryProcess(root, 2, 1, 2, 1) };
  const jobSlot = workerProcessState(leader).jobSlot;
  const member = { ...root, ...reserveDirectoryProcess(leader, 3, 2, 2, 1, jobSlot) };
  const descendant = { ...root, ...reserveDirectoryProcess(member, 4, 3, 3, 3) };
  readyForCollection(leader);
  readyForCollection(member);
  const original = Atomics.compareExchange;
  const interrupted = new Error("terminated after first member free");
  let stopped = false;
  const identity = workerProcessState(leader).signals.outcome.byteOffset - 5 * 8;
  Atomics.compareExchange = ((
    array: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    const value = original(array, index, expected, replacement);
    if (
      !stopped &&
      array instanceof BigInt64Array &&
      array.buffer === root.directory &&
      array.byteOffset === identity &&
      expected === packedControl(2, 4) &&
      replacement === 0n
    ) {
      stopped = true;
      throw interrupted;
    }
    return value;
  }) as typeof Atomics.compareExchange;
  try {
    expect(() => collectDirectoryJob(root.directory, jobSlot, 2)).toThrow(interrupted);
  } finally {
    Atomics.compareExchange = original;
  }
  helpDirectoryJobs(root.directory);
  expect(stopped).toBe(true);
  expect(directorySlots(root.directory)).toHaveLength(2);
  expect(controlLoad(workerProcessState(descendant).controlParent)).toBe(1);
  expect(controlLoad(workerProcessState(descendant).jobControlParent)).toBe(1);
});

test("an internal readiness SRCH race cannot skip physical termination or orphan collection", async () => {
  let terminated = 0;
  const f = await fixture({
    capacity: 3,
    terminate() {
      terminated++;
    },
    beforeActivation(supervisor) {
      supervisor.registerJobReadiness(() => {
        throw new ProcessError(ProcessErrno.SRCH, "captured job header was recycled");
      });
    },
  });
  const parent = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(parent);
  const client = f.client(f.broker.get(parent)!);
  const child = spawnBlocking(client, parent, request());
  await f.flush();
  await f.supervisor.start(child);
  expect(() => f.supervisor.exit(child, 3)).not.toThrow();
  expect(f.supervisor.get(child)?.result?.code).toBe(3);
  expect(() => f.supervisor.exit(parent, 4)).not.toThrow();
  expect(terminated).toBe(2);
  expect(f.supervisor.get(child)).toBeUndefined();
});

test("host collective signaling ignores collection between its retained-record check and outcome snapshot", async () => {
  const f = await fixture({ capacity: 3 });
  const leader = spawnBlocking(f.root, 1, request());
  await f.flush();
  const job = f.root.jobOf(leader);
  const member = spawnBlocking(f.root, 1, request({ job }));
  await f.flush();
  const transport = f.broker.get(member)!,
    state = workerProcessState(transport);
  f.supervisor.onChildExit((event) => {
    if (event.pid === leader) f.supervisor.exit(member, 4);
  });
  const original = Atomics.load;
  let raced = false;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    const value = original(array, index);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      array.buffer.byteLength === state.signals.outcome.buffer.byteLength &&
      array.byteOffset === state.signals.outcome.byteOffset &&
      index === 0 &&
      f.supervisor.get(member)?.result &&
      controlLoad(state.jobConfirmed) === 1
    ) {
      raced = true;
      collectDirectoryProcess(transport);
    }
    return value;
  }) as typeof Atomics.load;
  try {
    expect(() => f.supervisor.killJob(job, 15)).not.toThrow();
  } finally {
    Atomics.load = original;
  }
  expect(raced).toBe(true);
  expect(f.supervisor.get(leader)?.result?.status).toBe(143);
  expect(f.supervisor.get(member)?.result?.status).toBe(143);
  f.broker.pump();
  expect(f.supervisor.get(member)).toBeUndefined();
});

test("supervisor disposal skips unacknowledged collected records and still stops live members", async () => {
  let terminated = 0;
  const f = await fixture({
    capacity: 3,
    terminate() {
      terminated++;
    },
  });
  const old = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(old);
  const oldState = workerProcessState(f.broker.get(old)!);
  const { fd, counts } = f.source(f.root.options.descriptors);
  const live = spawnBlocking(f.root, 1, request({ fds: [{ child: 1, parent: fd }] }));
  f.root.options.descriptors.close(fd);
  await f.flush();
  await f.supervisor.start(live);
  f.supervisor.exit(old, 21);
  const silent = new WorkerProcessClient({ ...f.root.options, postMessage() {} });
  expect(silent.waitJob(1, oldState.job)?.code).toBe(21);
  expect(() => readOutcome(oldState.signals.outcome)).toThrow("collected");
  expect(f.supervisor.get(old)?.result?.code).toBe(21); // No host receipt or pump yet.
  expect(counts[0]).toBe(1);
  expect(() => f.supervisor.dispose()).not.toThrow();
  expect(terminated).toBe(2);
  expect(counts[0]).toBe(0);
  expect(Array.from(f.supervisor.table.values())).toEqual([]);
  expect(Array.from(f.supervisor.table.jobValues())).toEqual([]);
});

test("a parent that dies while its spawn is described reserves nothing and keeps its job collectable", () => {
  const transport = createWorkerProcessTransport({ capacity: 2 });
  const descriptors = new DescriptorTable();
  cleanups.push(() => descriptors.dispose());
  const owner = createOwnerCommits(transport);
  cleanups.push(() => owner.dispose());
  const { codec, source } = fakeCodec();
  const { fd, counts } = source(descriptors, "directory");
  const root = workerProcessState(transport);
  const failure = new Error("source revoked during export");
  let posted = 0;
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    codec: {
      ...codec,
      export() {
        claimOutcome(root.signals.outcome, { kind: "signaled", code: 9 });
        throw failure;
      },
    },
    postMessage() {
      posted++;
    },
    processOwner: owner.channel(transport),
  });
  let caught: unknown;
  try {
    spawnBlocking(client, root.pid, request({ fds: [{ child: 3, parent: fd }] }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ message: failure.message, errno: 29 });
  expect(posted).toBe(0);
  expect(owner.payloads.size).toBe(0);
  expect(counts[0]).toBe(1);
  expect(directorySlots(transport.directory)).toEqual([0]);
  expect(directoryJobs(transport.directory)).toEqual([root.jobSlot]);
  helpDirectoryJobs(transport.directory);
  expect(directoryJobs(transport.directory)).toEqual([root.jobSlot]);
  // The remaining allocator capacity can admit another independent process/job.
  const next = { ...transport, ...reserveDirectoryProcess(transport, 3, root.pid, 3, root.pid) };
  const nextState = workerProcessState(next);
  expect(nextState.job).toBe(3);
  expect(directorySlots(transport.directory)).toHaveLength(2);
  expect(directoryJobs(transport.directory)).toHaveLength(2);
  claimOutcome(nextState.signals.outcome, { kind: "exited", code: 0 });
  confirmWorkerProcessJob(next); // Dead parent's safe child is automatically collected.
  collectDirectoryJob(transport.directory, nextState.jobSlot, nextState.job);
  confirmWorkerProcessJob(transport);
  collectDirectoryJob(transport.directory, root.jobSlot, root.job);
  expect(directorySlots(transport.directory)).toEqual([]);
  expect(directoryJobs(transport.directory)).toEqual([]);
});

/**
 * The process owner's commit-turn reservation, driven directly so a test can interleave inside
 * the directory's own CAS steps; the owner refuses a join to a job it cannot find with CHILD.
 */
function ownerReserve(
  parent: WorkerProcessTransport,
  identities: InstanceType<typeof ProcessIdentityAllocator>,
  selector: number,
): WorkerProcessTransport {
  const existing = selector > 0 ? findDirectoryJob(parent.directory, selector) : undefined;
  if (selector > 0 && !existing)
    throw new ProcessError(ProcessErrno.CHILD, "unknown or collected job");
  const job = existing?.id ?? identities.job();
  const reserved = reserveDirectorySpawn(
    { directory: parent.directory, slot: parent.slot, pid: parent.pid },
    identities.pid(),
    job,
    existing?.ownerPid ?? parent.pid,
    existing?.slot,
    false,
    "independent",
    "process",
  );
  return {
    ...parent,
    ...reserved,
    lifetime: createDirectoryLifetime(reserved.directory, reserved.pid),
    generation: 1,
    bindings: [],
    resources: [],
  };
}

test("a new job stays private when its leader's full process-slot scan races a public join", () => {
  const root = createWorkerProcessTransport({ capacity: 3 });
  const identities = new ProcessIdentityAllocator(root.identity);
  const rootJob = workerProcessState(root).job;
  const parent = ownerReserve(root, identities, rootJob);
  const parentPid = parent.pid;
  const filler = ownerReserve(root, identities, rootJob);
  readyForCollection(filler);
  const original = Atomics.compareExchange;
  let raced = false,
    joinError: unknown;
  const offset = workerProcessState(filler).signals.outcome.byteOffset - 5 * 8;
  Atomics.compareExchange = ((
    array: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    const previous = original(array, index, expected, replacement);
    if (
      !raced &&
      array instanceof BigInt64Array &&
      array.buffer === root.directory &&
      array.byteOffset + index * 8 === offset &&
      expected === 0n &&
      replacement === packedControl(4, 2)
    ) {
      raced = true;
      collectDirectoryProcess(filler);
      try {
        ownerReserve(parent, identities, 2);
      } catch (error) {
        joinError = error;
      }
    }
    return previous;
  }) as typeof Atomics.compareExchange;
  try {
    expectErrno(() => ownerReserve(root, identities, -1), ProcessErrno.AGAIN);
  } finally {
    Atomics.compareExchange = original;
  }
  expect(raced).toBe(true);
  expect(joinError).toMatchObject({ name: "ProcessError", errno: ProcessErrno.CHILD });
  expect(Array.from(directoryProcesses(root.directory), (state) => state.pid)).toEqual([
    1,
    parentPid,
  ]);
  expect(directoryJobs(root.directory)).toEqual([0]);
  helpDirectoryJobs(root.directory);
  expect(directoryJobs(root.directory)).toEqual([0]);
  const next = ownerReserve(parent, identities, -1);
  const nextState = workerProcessState(next);
  expect(nextState.jobLeaderPid).toBe(next.pid);
  expect(nextState.jobOwner).toBe(parentPid);
  expect(readOutcome(nextState.jobOutcome)).toBeNull();
  expect(directorySlots(root.directory)).toHaveLength(3);
  expect(directoryJobs(root.directory)).toHaveLength(2);
  readyForCollection(next);
  collectDirectoryProcess(next);
  collectDirectoryJob(root.directory, nextState.jobSlot, nextState.job);
  readyForCollection(parent);
  collectDirectoryProcess(parent);
  const rootState = workerProcessState(root);
  readyForCollection(root);
  collectDirectoryJob(root.directory, rootState.jobSlot, rootState.job);
  expect(directorySlots(root.directory)).toEqual([]);
  expect(directoryJobs(root.directory)).toEqual([]);
});

test("a successfully published new job is joinable with its original leader and typed outcome", async () => {
  const f = await fixture({ capacity: 3 });
  const leader = spawnBlocking(f.root, 1, request());
  await f.flush();
  const job = f.root.jobOf(leader);
  const member = spawnBlocking(f.root, 1, request({ job }));
  await f.flush();
  expect(workerProcessState(f.broker.get(member)!)).toMatchObject({
    job,
    jobLeaderPid: leader,
    jobOwner: 1,
  });
  f.supervisor.exit(leader, 27);
  f.supervisor.exit(member, 4);
  expect(f.root.waitJob(1, job)?.code).toBe(27);
  await f.flush();
  expect(directorySlots(f.transport.directory)).toEqual([0]);
  expect(directoryJobs(f.transport.directory)).toEqual([0]);
});

for (const joining of [false, true]) {
  test(`process initialization failure rolls back ${joining ? "joined membership" : "private job"} and its captured process reservation`, () => {
    const root = createWorkerProcessTransport({ capacity: 2 });
    const rootState = workerProcessState(root);
    const processStride = (rootState.jobOutcome.byteOffset - 32 - 3 * 8) / 2;
    const original = Atomics.store;
    const failure = new Error("initialization interrupted");
    let interrupted = false;
    Atomics.store = ((array: BigInt64Array, index: number, value: bigint) => {
      if (
        !interrupted &&
        array instanceof BigInt64Array &&
        array.buffer === root.directory &&
        array.byteOffset === 32 + processStride &&
        index === 1 &&
        value === packedControl(2, 1)
      ) {
        interrupted = true;
        throw failure;
      }
      return original(array, index, value);
    }) as typeof Atomics.store;
    try {
      expect(() =>
        reserveDirectoryProcess(
          root,
          2,
          1,
          joining ? rootState.job : 2,
          1,
          joining ? rootState.jobSlot : undefined,
        ),
      ).toThrow(failure);
    } finally {
      Atomics.store = original;
    }
    expect(interrupted).toBe(true);
    expect(directorySlots(root.directory)).toEqual([0]);
    expect(directoryJobs(root.directory)).toEqual([0]);
    expect(controlLoad(rootState.jobPending)).toBe(1);
    const next = { ...root, ...reserveDirectoryProcess(root, 3, 1, 3, 1) };
    const state = workerProcessState(next);
    expect(state.pid).toBe(3);
    readyForCollection(next);
    collectDirectoryJob(root.directory, state.jobSlot, state.job);
    readyForCollection(root);
    collectDirectoryJob(root.directory, rootState.jobSlot, rootState.job);
    expect(directorySlots(root.directory)).toEqual([]);
    expect(directoryJobs(root.directory)).toEqual([]);
  });
}

for (const completion of ["exit", "kill"] as const) {
  test(`worker wait collects direct child but wait_job retains a live grandchild until ${completion}`, async () => {
    const f = await fixture({ capacity: 3 });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const abi = new ProcessABI({
      processIdentity: f.root.processIdentity,
      memory,
      descriptors: f.root.options.descriptors,
      fs: new MemFS(),
      pid: f.root.pid,
      service: f.root,
      signals: f.root.signals,
    });
    const view = new DataView(memory.buffer);
    const leaderPid = spawnBlocking(f.root, f.root.pid, request());
    await f.flush();
    const job = f.root.jobOf(leaderPid),
      leader = f.client(f.broker.get(leaderPid)!);
    const grandchildPid = spawnBlocking(leader, leaderPid, request({ job }));
    await f.flush();
    const grandchild = f.client(f.broker.get(grandchildPid)!);
    expect(abi.imports.waitid!(1, leaderPid, 5, 64)).toBe(0);
    expect(view.getInt32(64, true)).toBe(0);
    leader.exit({ kind: "exited", code: 23 });
    await f.flush();
    // Exactly bash-web's order: collect direct children first, then wait on their group.
    expect(abi.imports.waitid!(1, leaderPid, 5, 64)).toBe(0);
    expect(view.getInt32(64, true)).toBe(leaderPid);
    expect(view.getInt32(72, true)).toBe(23);
    expect(abi.imports.waitid!(1, leaderPid, 5, 64)).toBe(-12);
    await f.flush();
    expect(directorySlots(f.transport.directory)).toHaveLength(2);
    expect(f.supervisor.get(leaderPid)).toBeUndefined();
    for (let repeat = 0; repeat < 3; repeat++) expect(abi.imports.wait_job!(job, 1, 80)).toBe(-6);
    // The orphan remains controllable even though its original parent's slot is gone.
    if (completion === "kill") f.root.kill(grandchildPid, 9);
    else grandchild.exit({ kind: "exited", code: 7 });
    await f.flush();
    expect(abi.imports.wait_job!(job, 1, 80)).toBe(0);
    expect(view.getInt32(84, true)).toBe(23);
    expect(abi.imports.wait_job!(job, 1, 80)).toBe(-12);
    await f.flush();
    expect(directorySlots(f.transport.directory)).toHaveLength(1);
    expect(directoryJobs(f.transport.directory)).toHaveLength(1);
  });
}

test("worker child polling is observational and the consuming wait releases capacity before its receipt", async () => {
  const f = await fixture({ capacity: 2 });
  const memory = new WebAssembly.Memory({ initial: 1 });
  const abi = new ProcessABI({
    processIdentity: f.root.processIdentity,
    memory,
    descriptors: f.root.options.descriptors,
    fs: new MemFS(),
    pid: f.root.pid,
    service: f.root,
    signals: f.root.signals,
  });
  const pid = spawnBlocking(f.root, f.root.pid, request({ job: f.root.job }));
  await f.flush();
  const view = new DataView(memory.buffer);
  view.setUint32(256, 2, true);
  view.setUint32(260, pid, true);
  f.supervisor.exit(pid, 31);
  for (let repeat = 0; repeat < 3; repeat++) {
    expect(abi.imports.poll!(256, 1, 0, 512)).toBe(1);
    expect(directorySlots(f.transport.directory)).toHaveLength(2);
  }
  expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(0);
  expect(view.getInt32(64, true)).toBe(pid);
  expect(view.getInt32(72, true)).toBe(31);
  expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(-12);
  expect(abi.imports.poll!(256, 1, 0, 512)).toBe(-12);
  const next = spawnBlocking(f.root, f.root.pid, request({ job: f.root.job }));
  expect(next).toBeGreaterThan(pid);
  await f.flush();
  expect(f.supervisor.get(pid)).toBeUndefined();
  expect(f.supervisor.get(next)).toBeDefined();
});

test("failed executable spawns release their slots through individual waits beyond directory capacity", async () => {
  const f = await fixture({ capacity: 2 });
  for (let iteration = 0; iteration < 32; iteration++) {
    const pid = spawnBlocking(
      f.root,
      f.root.pid,
      request({ executable: "missing", job: f.root.job }),
    );
    await f.flush();
    await f.supervisor.start(pid);
    expect(f.root.wait(f.root.pid, pid)).toMatchObject({ kind: "start-failed", error: "ENOENT" });
    expect(directorySlots(f.transport.directory)).toHaveLength(1);
    await f.flush();
    expect(f.supervisor.get(pid)).toBeUndefined();
    expect(f.broker.get(pid)).toBeUndefined();
  }
});

/** A supervisor holding `transport` as its root that must never launch a child. */
function launchlessSupervisor(transport: WorkerProcessTransport): ProcessSupervisor {
  const state = workerProcessState(transport);
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("must not launch");
    },
  });
  supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  });
  return supervisor;
}

for (const [error, name, code] of [
  [new RangeError("codec allocation"), "ENOMEM", 12],
  [new Error("codec failed"), "EIO", 5],
] as const) {
  test(`codec construction failure publishes ${name} and waits for its host cleanup fence`, async () => {
    const transport = createWorkerProcessTransport(),
      descriptors = new DescriptorTable();
    const codec: WorkerDescriptorCodec = {
      export() {},
      import() {
        throw new Error("unused");
      },
      discard() {},
    };
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
      }),
      fence = new Promise<void>((resolve) => {
        release = resolve;
      });
    // Admission activates the supervisor before it builds the child's codec.
    const supervisor = launchlessSupervisor(transport);
    const broker = new WorkerProcessBroker({
      supervisor: () => Promise.resolve(supervisor),
      codec() {
        throw error;
      },
      quiesce() {
        enter();
        return fence;
      },
    });
    broker.adoptRoot(transport);
    const owner = createOwnerHarness({ broker, root: transport });
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec,
      postMessage() {},
      processOwner: owner.channel(transport),
    });
    try {
      const pid = await publishHostSpawn(client, client.pid, request());
      const state = workerProcessState(owner.transport(pid)),
        job = state.job;
      const pending = owner.admitted(pid);
      await entered;
      expect(readOutcome(state.signals.outcome)).toEqual({
        kind: "start-failed",
        error: name,
        code,
        status: null,
      });
      expect(client.wait(client.pid, pid)).toBeNull();
      release();
      await pending;
      expect(client.wait(client.pid, pid)).toMatchObject({ kind: "start-failed", error: name });
      expect(client.waitJob(client.pid, job)).toMatchObject({ kind: "start-failed", error: name });
    } finally {
      release();
      owner.dispose();
      broker.dispose();
      supervisor.dispose();
      descriptors.dispose();
    }
  });
}

for (const phase of ["before disposal", "after disposal", "failed fence"] as const) {
  test(`rejected retained tokens confirm only after release and a successful fence ${phase}`, async () => {
    const transport = createWorkerProcessTransport(),
      descriptors = new DescriptorTable();
    const errors: unknown[] = [];
    const { codec, source } = fakeCodec();
    const inherited = source(descriptors);
    let recover = false,
      release!: () => void,
      entered!: () => void;
    const fence = new Promise<void>((resolve) => {
        release = resolve;
      }),
      started = new Promise<void>((resolve) => {
        entered = resolve;
      });
    const supervisor = launchlessSupervisor(transport);
    const broker = new WorkerProcessBroker({
      supervisor: () => Promise.resolve(supervisor),
      codec() {
        if (!recover) throw new RangeError("codec allocation");
        return codec;
      },
      quiesce() {
        entered();
        return phase === "failed fence" ? Promise.reject(new Error("failed fence")) : fence;
      },
      onError(error) {
        errors.push(error);
      },
    });
    broker.adoptRoot(transport);
    const owner = createOwnerHarness({ broker, root: transport });
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec,
      postMessage() {},
      processOwner: owner.channel(transport),
    });
    try {
      const pid = await publishHostSpawn(
        client,
        client.pid,
        request({ fds: [{ child: 3, parent: inherited.fd }] }),
      );
      const child = owner.transport(pid),
        state = workerProcessState(child),
        job = state.job;
      const pending = owner.admitted(pid);
      await started;
      expect(client.wait(client.pid, pid)).toBeNull();
      expect(inherited.counts[0]).toBe(2);
      if (phase === "before disposal") {
        release();
        await pending;
      }
      if (phase === "failed fence") await pending;
      recover = true;
      broker.dispose();
      expect(inherited.counts[0]).toBe(1);
      if (phase === "after disposal") {
        expect(client.wait(client.pid, pid)).toBeNull();
        release();
        await pending;
      }
      if (phase === "failed fence") expect(client.wait(client.pid, pid)).toBeNull();
      else {
        // Disposal killed the parent, so safe confirmation also retires its orphan child.
        expectErrno(() => client.wait(client.pid, pid), ProcessErrno.CHILD);
        expect(directorySlots(child.directory)).not.toContain(child.slot);
        const group = directoryJob(child.directory, state.jobSlot, job);
        expect(controlLoad(group.pending)).toBe(0);
        expect(readOutcome(group.outcome)).toMatchObject({ kind: "start-failed", error: "ENOMEM" });
        collectDirectoryJob(child.directory, group.slot, job);
      }
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      release();
      owner.dispose();
      broker.dispose();
      supervisor.dispose();
      descriptors.dispose();
    }
  });
}

for (const ordering of ["before-claim", "after-claim", "helper-header"] as const)
  for (const recycle of [false, true]) {
    test(`wait_job preserves its claim result when a helper retires ${ordering}${recycle ? " and recycles the slot" : ""}`, async () => {
      const f = await fixture({ capacity: 2 });
      const memory = new WebAssembly.Memory({ initial: 1 });
      const abi = new ProcessABI({
        processIdentity: f.root.processIdentity,
        memory,
        descriptors: f.root.options.descriptors,
        fs: new MemFS(),
        pid: f.root.pid,
        service: f.root,
        signals: f.root.signals,
      });
      const view = new DataView(memory.buffer);
      const pid = spawnBlocking(f.root, 1, request());
      await f.flush();
      const state = workerProcessState(f.broker.get(pid)!);
      const group = directoryJob(f.transport.directory, state.jobSlot, state.job);
      f.supervisor.exit(pid, 23);
      const cas = Atomics.compareExchange,
        load = Atomics.load;
      let claimed = false,
        raced = false,
        nextPid: number | undefined;
      const retire = () => {
        raced = true;
        if (ordering === "before-claim") expect(f.root.waitJob(1, group.id)?.code).toBe(23);
        else helpDirectoryJobs(f.transport.directory);
        expectErrno(() => f.root.waitJob(1, group.id), ProcessErrno.CHILD);
        if (recycle) nextPid = spawnBlocking(f.root, 1, request());
      };
      Atomics.compareExchange = ((
        array: BigInt64Array,
        index: number,
        expected: bigint,
        replacement: bigint,
      ) => {
        const target =
          !raced &&
          array instanceof BigInt64Array &&
          array.buffer === f.transport.directory &&
          array.byteOffset === group.pending.byteOffset &&
          index === 0 &&
          expected === packedControl(group.id, 0) &&
          replacement === packedControl(group.id, -1);
        if (target && ordering === "before-claim") retire();
        const previous = cas(array, index, expected, replacement);
        if (target && previous === expected) claimed = true;
        if (target && ordering === "after-claim") retire();
        return previous;
      }) as typeof Atomics.compareExchange;
      Atomics.load = ((array: BigInt64Array, index: number) => {
        if (
          ordering === "helper-header" &&
          claimed &&
          !raced &&
          array instanceof BigInt64Array &&
          array.buffer === f.transport.directory &&
          array.byteOffset + index * 8 === group.pending.byteOffset
        )
          retire();
        return load(array, index);
      }) as typeof Atomics.load;
      view.setInt32(64, -99, true);
      view.setInt32(68, -99, true);
      let result: number;
      try {
        result = abi.imports.wait_job!(group.id, 1, 64);
      } finally {
        Atomics.compareExchange = cas;
        Atomics.load = load;
      }
      expect(raced).toBe(true);
      expect(result).toBe(ordering === "before-claim" ? -ProcessErrno.CHILD : 0);
      expect(view.getInt32(64, true)).toBe(ordering === "before-claim" ? -99 : 0);
      expect(view.getInt32(68, true)).toBe(ordering === "before-claim" ? -99 : 23);
      expect(abi.imports.wait_job!(group.id, 1, 64)).toBe(-ProcessErrno.CHILD);
      expect(abi.imports.wait_job!(999999, 1, 64)).toBe(-ProcessErrno.SRCH);
      expectErrno(() => controlCas(group.pending, 0, 0, 9), ProcessErrno.SRCH);
      if (nextPid !== undefined) {
        await f.owner.settle();
        const next = workerProcessState(f.owner.transport(nextPid));
        expect(next.pid).toBe(nextPid);
        expect(next.jobSlot).toBe(group.slot);
        expect(controlLoad(next.jobPending)).toBe(1);
        expect(readOutcome(next.jobOutcome)).toBeNull();
      }
      await f.flush();
    });
  }

for (const [snapshot, field, selectedRead] of [
  ["authorization", "controlParent", 1],
  ["readiness", "pending", 2],
  ["outcome", "outcome", 1],
  ["collection-readiness", "pending", 3],
] as const) {
  test(`a competing collector during the ${snapshot} snapshot reports ECHILD`, async () => {
    const f = await fixture({ capacity: 2 });
    const pid = spawnBlocking(f.root, 1, request());
    await f.flush();
    const state = workerProcessState(f.broker.get(pid)!);
    const group = directoryJob(f.transport.directory, state.jobSlot, state.job);
    f.supervisor.exit(pid, 23);
    const offset = group[field].byteOffset;
    const original = Atomics.load;
    let reads = 0,
      raced = false;
    Atomics.load = ((array: BigInt64Array, index: number) => {
      const target =
        !raced &&
        array instanceof BigInt64Array &&
        array.buffer === f.transport.directory &&
        array.byteOffset + index * 8 === offset;
      if (target && ++reads === selectedRead) {
        raced = true;
        expect(f.root.waitJob(1, group.id)?.code).toBe(23);
        spawnBlocking(f.root, 1, request());
      }
      return original(array, index);
    }) as typeof Atomics.load;
    try {
      expectErrno(() => f.root.waitJob(1, group.id), ProcessErrno.CHILD);
    } finally {
      Atomics.load = original;
    }
    expect(raced).toBe(true);
    await f.flush();
  });
}

test("a sealed pending job reports ECHILD while its header remains live", async () => {
  const f = await fixture({ capacity: 2 });
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = new DataView(memory.buffer);
  view.setInt32(64, -99, true);
  view.setInt32(68, -99, true);
  const abi = new ProcessABI({
    processIdentity: f.root.processIdentity,
    memory,
    descriptors: f.root.options.descriptors,
    fs: new MemFS(),
    pid: f.root.pid,
    service: f.root,
    signals: f.root.signals,
  });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const state = workerProcessState(f.broker.get(pid)!);
  const group = directoryJob(f.transport.directory, state.jobSlot, state.job);
  f.supervisor.exit(pid, 23);
  const original = Atomics.load;
  let sealed = false;
  Atomics.load = ((array: BigInt64Array, index: number) => {
    const target =
      !sealed &&
      array instanceof BigInt64Array &&
      array.buffer === f.transport.directory &&
      array.byteOffset + index * 8 === group.outcome.byteOffset;
    if (target) {
      sealed = true;
      const pending = new BigInt64Array(f.transport.directory, group.pending.byteOffset, 1);
      expect(
        Atomics.compareExchange(
          pending,
          0,
          packedControl(group.id, 0),
          packedControl(group.id, -1),
        ),
      ).toBe(packedControl(group.id, 0));
      const header = new BigInt64Array(f.transport.directory, group.outcome.byteOffset - 24, 1);
      expect(Atomics.load(header, 0)).toBe(packedControl(group.id, 1));
    }
    return original(array, index);
  }) as typeof Atomics.load;
  try {
    expect(abi.imports.wait_job!(group.id, 1, 64)).toBe(-ProcessErrno.CHILD);
  } finally {
    Atomics.load = original;
  }
  expect(sealed).toBe(true);
  expect(view.getInt32(64, true)).toBe(-99);
  expect(view.getInt32(68, true)).toBe(-99);
  expect(controlLoad(group.pending)).toBe(-1);
  expect(readOutcome(group.outcome)).toMatchObject({ kind: "exited", code: 23 });
  helpDirectoryJobs(f.transport.directory);
  await f.flush();
});

for (const boundary of ["load", "compareExchange"] as const) {
  test(`failed-start retirement tolerates a public job reap racing its ${boundary}`, async () => {
    const launch = Promise.withResolvers<ProcessHandle>();
    const errors: unknown[] = [];
    const f = await fixture({
      capacity: 3,
      launch: () => launch.promise,
      onError: (error) => errors.push(error),
    });
    const pid = spawnBlocking(f.root, 1, request());
    await f.flush();
    const state = workerProcessState(f.broker.get(pid)!);
    const group = findDirectoryJob(f.transport.directory, state.job)!;
    const load = Atomics.load,
      compareExchange = Atomics.compareExchange;
    let raced = false,
      replacementPid = 0;
    const reap = (array: BigInt64Array) => {
      if (
        raced ||
        array.buffer !== f.transport.directory ||
        array.byteOffset !== group.retirement.byteOffset
      )
        return;
      raced = true;
      expect(f.root.waitJob(1, state.job)).toMatchObject({ kind: "start-failed", error: "EIO" });
      // Its launch payload stays in flight: only the reserved job row matters here.
      f.owner.hold();
      replacementPid = spawnBlocking(f.root, 1, request());
    };
    const racingLoad = (array: BigInt64Array, index: number) => {
      const value = load(array, index);
      reap(array);
      return value;
    };
    const racingCas = (array: BigInt64Array, index: number, expected: bigint, value: bigint) => {
      reap(array);
      return compareExchange(array, index, expected, value);
    };
    try {
      if (boundary === "load") Atomics.load = racingLoad as typeof Atomics.load;
      else Atomics.compareExchange = racingCas as typeof Atomics.compareExchange;
      const rejection = new Error("intentional adapter startup rejection");
      launch.reject(rejection);
      await f.supervisor.start(pid);
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
      expect(raced).toBe(true);
      expect(errors).toEqual([rejection]);
      await f.owner.settle();
      const replacement = workerProcessState(f.owner.transport(replacementPid));
      expect(replacement.jobSlot).toBe(group.slot);
      expect(controlLoad(replacement.jobPending)).toBe(1);
      expect(
        controlLoad(findDirectoryJob(f.transport.directory, replacement.job)!.retirement),
      ).toBe(0);
      expect(readOutcome(replacement.jobOutcome)).toBeNull();
    } finally {
      Atomics.load = load;
      Atomics.compareExchange = compareExchange;
      launch.reject(new Error("cleanup"));
    }
  });
}

test("retirement publication preserves physical-stop debt and failure", async () => {
  const stopping = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const f = await fixture({
    terminate: () => stopping.promise,
    onError: (error) => errors.push(error),
  });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await f.supervisor.start(pid);
  const state = workerProcessState(f.broker.get(pid)!);
  const group = findDirectoryJob(f.transport.directory, state.job)!;
  f.supervisor.exit(pid, 0);
  expect(f.root.jobEmpty(1, state.job)).toBe(true);
  expect(f.root.jobCleanupReady(1, state.job)).toBe(false);
  expect(controlLoad(group.retirement)).toBe(0);
  const failure = new Error("physical stop failed");
  stopping.reject(failure);
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
  expect(controlLoad(group.retirement)).toBe(-29);
  expectErrno(() => f.root.jobCleanupReady(1, state.job), 29);
  expect(errors).toEqual([failure]);
});

test("a late handle acquired after cancellation remains retirement debt until physical stop", async () => {
  const admission = Promise.withResolvers<ProcessHandle>();
  const stopping = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<void>();
  let stops = 0;
  const f = await fixture({
    launch() {
      launched.resolve();
      return admission.promise;
    },
  });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  await launched.promise;
  const state = workerProcessState(f.broker.get(pid)!);
  f.supervisor.kill(pid, 9);
  const starting = f.supervisor.start(pid);
  expect(f.root.jobCleanupReady(1, state.job)).toBe(false);
  admission.resolve({
    terminate() {
      stops++;
      return stopping.promise;
    },
  });
  try {
    await starting;
    expect(stops).toBe(1);
    expect(f.root.jobCleanupReady(1, state.job)).toBe(false);
    stopping.resolve();
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    expect(f.root.jobCleanupReady(1, state.job)).toBe(true);
    expect(f.root.waitJob(1, state.job)).toMatchObject({ kind: "signaled", code: 9 });
  } finally {
    admission.resolve({ terminate() {} });
    stopping.resolve();
    await starting;
  }
});

test("retirement publication reports SRCH while its captured job remains live", async () => {
  const launch = Promise.withResolvers<ProcessHandle>();
  const errors: unknown[] = [];
  const f = await fixture({ launch: () => launch.promise, onError: (error) => errors.push(error) });
  const pid = spawnBlocking(f.root, 1, request());
  await f.flush();
  const state = workerProcessState(f.broker.get(pid)!);
  const group = findDirectoryJob(f.transport.directory, state.job)!;
  const load = Atomics.load;
  const error = new ProcessError(ProcessErrno.SRCH, "live retirement store failed");
  let injected = false;
  const failingLoad = (array: BigInt64Array, index: number) => {
    if (
      !injected &&
      array.buffer === f.transport.directory &&
      array.byteOffset === group.retirement.byteOffset
    ) {
      injected = true;
      throw error;
    }
    return load(array, index);
  };
  try {
    Atomics.load = failingLoad as typeof Atomics.load;
    const rejection = new Error("intentional adapter startup rejection");
    launch.reject(rejection);
    await f.supervisor.start(pid);
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    expect(injected).toBe(true);
    expect(group.retirement.valid()).toBe(true);
    expect(errors).toEqual([rejection, error]);
  } finally {
    Atomics.load = load;
    launch.reject(new Error("cleanup"));
  }
});

/** A new job owned by `owner`, led by one member that `owner` spawned. */
function directoryOwnedJob(
  owner: WorkerProcessTransport,
  ids: InstanceType<typeof ProcessIdentityAllocator>,
  lifetime: "caller-fatal" | "independent",
) {
  const job = ids.job();
  const member = {
    ...owner,
    ...reserveDirectoryProcess(
      owner,
      ids.pid(),
      owner.pid,
      job,
      owner.pid,
      undefined,
      true,
      lifetime,
    ),
  };
  const group = findDirectoryJob(owner.directory, job)!;
  return { member, job, slot: group.slot, lifetime: group.lifetime, pending: group.pending };
}
const signalledByKill = (process: WorkerProcessTransport) =>
  claimOutcome(workerProcessState(process).signals.outcome, { kind: "signaled", code: 9 });
/** Runs `inject` once, right after a scan's next load of the slot marks (header word 3). */
function afterNextMarkLoad(directory: SharedArrayBuffer, inject: () => void): void {
  const original = Atomics.load;
  cleanups.push(() => {
    Atomics.load = original;
  });
  Atomics.load = ((view: BigInt64Array, index: number) => {
    const value = original(view, index);
    if (view.buffer === directory && view.byteOffset + index * 8 === 24) {
      Atomics.load = original;
      inject();
    }
    return value;
  }) as typeof Atomics.load;
}

test("signal-0 lookups treat a non-integer process or job id as a miss", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  expect(peekDirectoryProcess(root.directory, root.pid)).toBeDefined();
  expect(peekDirectoryProcess(root.directory, 1.5)).toBeUndefined();
  expect(peekDirectoryJob(root.directory, Number.NaN)).toBeUndefined();
  expect(peekDirectoryJob(root.directory, Number.POSITIVE_INFINITY)).toBeUndefined();
});

test("an ordinary owner exit disarms its caller-fatal job, wakes the directory and kills nobody", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const owner = directoryOwnedJob(root, ids, "independent").member;
  const owned = directoryOwnedJob(owner, ids, "caller-fatal");
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "exited", code: 0 });
  const wake = new Int32Array(root.directory, 4, 1);
  const before = Atomics.load(wake, 0);
  settleDirectoryJobLifetimes(root.directory);
  expect(controlLoad(owned.lifetime)).toBe(2);
  expect(Atomics.load(wake, 0)).not.toBe(before);
  expect(readOutcome(workerProcessState(owned.member).signals.outcome)).toBeNull();
});

test("a caller-fatal job published past a settle's slot mark closes in the repeat a change forces", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const deadOwner = directoryOwnedJob(root, ids, "independent").member;
  const closing = directoryOwnedJob(deadOwner, ids, "caller-fatal");
  const lateOwner = directoryOwnedJob(root, ids, "independent").member;
  signalledByKill(deadOwner);
  let late: ReturnType<typeof directoryOwnedJob> | undefined;
  afterNextMarkLoad(root.directory, () => {
    late = directoryOwnedJob(lateOwner, ids, "caller-fatal");
    signalledByKill(lateOwner);
  });
  settleDirectoryJobLifetimes(root.directory);
  expect(late!.slot).toBeGreaterThan(closing.slot);
  expect(controlLoad(closing.lifetime)).toBe(3);
  expect(controlLoad(late!.lifetime)).toBe(3);
  expect(readOutcome(workerProcessState(late!.member).signals.outcome)).toMatchObject({
    kind: "signaled",
  });
});

test("a caller-fatal job published past a settle's slot mark closes in the next settle", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const lateOwner = directoryOwnedJob(root, ids, "independent").member;
  let late: ReturnType<typeof directoryOwnedJob> | undefined;
  afterNextMarkLoad(root.directory, () => {
    late = directoryOwnedJob(lateOwner, ids, "caller-fatal");
    signalledByKill(lateOwner);
  });
  // The racing settle may stop at the mark it read; the publication is unordered with it.
  settleDirectoryJobLifetimes(root.directory);
  settleDirectoryJobLifetimes(root.directory);
  expect(controlLoad(late!.lifetime)).toBe(3);
});

test("a job sealed behind the pump's group walk is finished by the next pump", async () => {
  const transport = createWorkerProcessTransport({ capacity: 16 });
  const supervisor = launchlessSupervisor(transport);
  cleanups.push(() => supervisor.dispose());
  const broker = new WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec: fakeCodec().codec,
  });
  cleanups.push(() => broker.dispose());
  broker.adoptRoot(transport);
  await broker["ready"]();
  const ids = new ProcessIdentityAllocator(transport.identity);
  const sealed = directoryOwnedJob(transport, ids, "independent");
  const later = directoryOwnedJob(transport, ids, "independent");
  expect(sealed.slot).toBeLessThan(later.slot);
  claimOutcome(workerProcessState(sealed.member).signals.outcome, { kind: "exited", code: 0 });
  confirmDirectoryProcess(sealed.member);
  // A consuming claimant publishes pending -1 just after the walk passes the sealed slot, while
  // it visits the later job, and stops there.
  const job = supervisor.job.bind(supervisor);
  let claimed = false;
  supervisor.job = ((id: number) => {
    if (id === later.job && !claimed) {
      claimed = true;
      const word = new BigInt64Array(transport.directory, sealed.pending.byteOffset, 1);
      Atomics.store(word, 0, packedControl(sealed.job, -1));
    }
    return job(id);
  }) as typeof supervisor.job;
  broker.pump();
  expect(claimed).toBe(true);
  broker.pump();
  expect(directoryJobs(transport.directory)).not.toContain(sealed.slot);
});
