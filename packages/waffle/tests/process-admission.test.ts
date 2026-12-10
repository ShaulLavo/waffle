import { testReservations } from "./fixtures/shared-memory-platform.js";
import { afterEach, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { ProcessHandle } from "../proc/types.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js";
import { revokeVfsIdentity as revokeFilesystem } from "../vfs/runtime-bridge.js";
import type { ProcessAdmissionEvent } from "../proc/admission.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { PipeErrno } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { requestSignal, SignalClaim } from "../proc/signals.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { ProcessTable } from "../proc/table.js";
import {
  ownerAttachmentPort,
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { inProcessOwner, payloadPipeReleased, spawnableFilesystem } from "./owner-page-helpers.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

async function fixture(
  options: {
    observerFailure?: "throw" | "reject";
    failModule?: boolean;
    failActivation?: boolean;
    launchResult?: Promise<ProcessHandle>;
    attach?: () => Promise<void>;
    onLaunching?: (broker: BrowserProcessBroker) => void;
  } = {},
) {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry();
  registry.register("fixture", {
    adapter: "fixture",
    module: options.failModule
      ? () => {
          throw new Error("source refused");
        }
      : module,
  });
  const events: ProcessAdmissionEvent[] = [],
    errors: unknown[] = [];
  let launches = 0,
    enteredLaunch!: () => void;
  const launchEntered = new Promise<void>((resolve) => {
    enteredLaunch = resolve;
  });
  const owner = inProcessOwner();
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry,
    processOwnerWorker: owner.source,
    filesystem: spawnableFilesystem(
      {
        connect() {
          throw new Error("unused");
        },
        revoke: revokeFilesystem,
        reap: revokeFilesystem,
        async quiesce() {},
      },
      options.attach ? { attach: options.attach } : {},
    ),
    activate: options.failActivation
      ? async () => {
          throw new Error("activation refused");
        }
      : undefined,
    launch() {
      launches++;
      enteredLaunch();
      return options.launchResult ?? { terminate() {} };
    },
    onError(error) {
      errors.push(error);
    },
    onProcessAdmission(event) {
      events.push(event);
      if (event.stage === "launching") options.onLaunching?.(broker);
      if (options.observerFailure === "throw") throw new Error("observer refused");
      if (options.observerFailure === "reject")
        return Promise.reject(new Error("async observer refused"));
    },
  });
  cleanups.push(() => broker.dispose());
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  root.data = { filesystem: createFilesystemIdentity() };
  await broker.adoptRuntimeRoot(root, { memory: [] });
  const messages: WorkerProcessMessage[] = [],
    descriptors = new DescriptorTable();
  cleanups.push(() => {
    descriptors.dispose();
  });
  const host = new WorkerPipeHost({
    transport: root,
    registry: (
      root.data as { pipeRegistry: ConstructorParameters<typeof WorkerPipeHost>[0]["registry"] }
    ).pipeRegistry,
    notice: (handle) => ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
    pipe: { capacity: 8, maxReaders: 8, maxWriters: 8 },
  });
  const [reader, writer] = host.createPipe(),
    fd = descriptors.open(writer, 1n, 1n);
  cleanups.push(() => {
    reader.close();
  });
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors,
    codec: host.codec(),
    postMessage(message) {
      messages.push(message);
    },
    processOwner: broker.processOwner(root.pid),
  });
  /**
   * Spawn a child holding the pipe's writer through the owner. With `hold`, its launch payload
   * stays between the owner and the page until `deliver`.
   */
  async function spawn(hold = false) {
    if (hold) owner.hold();
    const pid = await publishHostSpawn(client, client.pid, {
      executable: "fixture",
      argv: ["private argument"],
      env: { SECRET: "private environment" },
      cwd: "/",
      job: -1,
      fds: [{ child: 1, parent: fd }],
    });
    descriptors.close(fd);
    const payload = owner.workers[0]!.payloads.get(pid)!;
    return {
      pid,
      payload,
      transport: payload.transport as WorkerProcessTransport,
      released: payloadPipeReleased(payload, reader),
      deliver: () => owner.deliver(),
    };
  }
  return {
    broker,
    root,
    identities,
    table,
    events,
    errors,
    reader,
    spawn,
    host,
    owner,
    launchEntered,
    get launches() {
      return launches;
    },
  };
}

for (const observerFailure of [undefined, "throw", "reject"] as const)
  test(`admission events describe launch without leaking payloads or failing on observer ${observerFailure ?? "success"}`, async () => {
    const f = await fixture({ observerFailure }),
      child = await f.spawn();
    await f.broker.admitted(child.pid);
    const supervisor = await f.broker.ready();
    expect(f.events.map((event) => event.stage)).toEqual([
      "queued",
      "reserved",
      "bound",
      "starting",
      "launching",
      "launched",
    ]);
    expect(f.launches).toBe(1);
    expect(f.errors).toEqual([]);
    for (const event of f.events) {
      expect(Object.isFrozen(event)).toBe(true);
      expect(event).toEqual({
        pid: child.pid,
        parentPid: workerProcessState(f.root).pid,
        job: workerProcessState(child.transport).job,
        stage: event.stage,
        directory: workerProcessDirectoryId(child.transport),
      });
      expect(Object.keys(event).sort()).toEqual(["directory", "job", "parentPid", "pid", "stage"]);
    }
    expect(Number(child.released())).toBe(0);
    expect(f.reader.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN);
    supervisor.exit(child.pid, 0);
    await supervisor.waitForExit(workerProcessState(f.root).pid, child.pid);
    expect(Number(child.released())).toBe(1);
    expect(f.reader.tryRead([new Uint8Array(1)])).toBe(0);
  });

test("errors after a successful adapter launch are not admission rejections", async () => {
  const f = await fixture(),
    child = await f.spawn();
  await f.broker.admitted(child.pid);
  const supervisor = await f.broker.ready();
  expect(supervisor.get(child.pid)?.state).toBe("running");
  supervisor.failStart(child.pid, new Error("running worker failed"));
  await supervisor.waitForExit(workerProcessState(f.root).pid, child.pid);
  expect(f.events.filter((event) => event.stage === "rejected")).toEqual([]);
  expect(Number(child.released())).toBe(1);
});

test("launched waits for adapter promises from another realm", async () => {
  const sandbox = {} as { resolveLaunch(handle: ProcessHandle): void };
  const launchResult = runInNewContext(
    "new Promise(resolve => { globalThis.resolveLaunch = resolve; })",
    sandbox,
  ) as Promise<ProcessHandle>;
  expect(launchResult instanceof Promise).toBe(false);
  const handle = { terminate() {} };
  const f = await fixture({ launchResult });
  cleanups.push(() => {
    sandbox.resolveLaunch(handle);
  });
  const child = await f.spawn();
  try {
    await f.launchEntered;
    expect(f.events.at(-1)?.stage).toBe("launching");
  } finally {
    sandbox.resolveLaunch(handle);
  }
  const supervisor = await f.broker.ready();
  await supervisor.start(child.pid);
  expect(f.events.at(-1)?.stage).toBe("launched");
});

for (const [selected, reason] of [
  ["exited", "preselected-exit"],
  ["signaled", "preselected-signal"],
  ["start-failed", "preselected-start-failed"],
] as const)
  test(`preselected child ${selected} is distinguished from a launched worker`, async () => {
    const f = await fixture(),
      child = await f.spawn(true);
    if (selected === "signaled") requestSignal(workerProcessState(child.transport).signals, 9);
    else if (selected === "start-failed")
      claimOutcome(workerProcessState(child.transport).signals.outcome, {
        kind: "start-failed",
        code: 13,
      });
    else {
      const client = new WorkerProcessClient({
        transport: child.transport,
        descriptors: new DescriptorTable(),
        codec: f.host.codec(),
        postMessage() {},
      });
      client.exit({ kind: "exited", code: 0 });
    }
    await child.deliver();
    await f.broker.admitted(child.pid);
    const supervisor = await f.broker.ready();
    await supervisor.waitForExit(workerProcessState(f.root).pid, child.pid);
    expect(f.events.filter((event) => event.stage === "skipped")).toMatchObject([{ reason }]);
    expect(
      f.events.some((event) => event.stage === "launching" || event.stage === "launched"),
    ).toBe(false);
    expect(Number(child.released())).toBe(1);
  });

for (const failure of ["activation", "binding", "start"] as const)
  test(`a ${failure} failure reports its boundary and closes inherited writers`, async () => {
    const f = await fixture({
        failActivation: failure === "activation",
        failModule: failure === "start",
      }),
      child = await f.spawn(true);
    if (failure === "binding") child.transport.bindings[0]!.reference = 99;
    await child.deliver();
    await f.broker.admitted(child.pid);
    if (failure !== "activation") {
      const supervisor = await f.broker.ready();
      await supervisor.waitForExit(workerProcessState(f.root).pid, child.pid);
    }
    expect(f.events.filter((event) => event.stage === "rejected")).toMatchObject([
      { reason: `${failure}-failed` },
    ]);
    expect(readOutcome(workerProcessState(child.transport).signals.outcome)).toEqual({
      kind: "start-failed",
      code: 5,
      error: "EIO",
      status: null,
    });
    expect(f.events.some((event) => event.stage === "launched")).toBe(false);
    expect(Number(child.released())).toBe(1);
  });

test("a receipt whose attach finishes after suspension launches nothing and closes the inherited writer", async () => {
  const attached = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await fixture({
    attach: () => {
      entered.resolve();
      return attached.promise;
    },
  });
  const child = await f.spawn();
  await entered.promise;
  f.broker.suspend();
  attached.resolve();
  await f.broker.admitted(child.pid).catch(() => {});
  await until(() => Number(child.released()) === 1);
  expect(f.launches).toBe(0);
  expect(f.events.some((event) => event.stage === "launched")).toBe(false);
});

test("disposal from the launching observer launches nothing and does not wait on the launcher", async () => {
  const launcher = Promise.withResolvers<ProcessHandle>();
  let disposal: Promise<void> | undefined;
  const f = await fixture({
    launchResult: launcher.promise,
    onLaunching: (broker) => {
      disposal ??= broker.dispose();
    },
  });
  cleanups.push(() => launcher.resolve({ terminate() {} }));
  const child = await f.spawn();
  await until(() => disposal !== undefined);
  expect(f.launches).toBe(0);
  await disposal;
  expect(f.errors).toEqual([]);
  await until(() => Number(child.released()) === 1);
});

async function until(condition: () => boolean) {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition did not settle");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
