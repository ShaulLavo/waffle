import { expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js";
import type { VfsIdentity as FilesystemIdentity } from "../vfs/runtime-bridge.js";
import { commandExecTransfer, commandTransferBytes } from "../proc/command-transfer.js";
import { controlLoad } from "../proc/control.js";
import { readExecCompletion } from "../proc/exec.js";
import { findDirectoryJob } from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { readOutcome } from "../proc/outcome.js";
import { ExecutableRegistry, type CommandPrograms } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import type { ProcessContext, SpawnRequest } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessClientOptions,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import { guestChannel, inProcessOwner, spawnableFilesystem } from "./owner-page-helpers.js";

const ready = () => {};
const executable = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const request: SpawnRequest = {
  executable: "/guest",
  argv: ["guest"],
  cwd: "/",
  env: {},
  job: -1,
  fds: [],
};
const noDescriptors: WorkerDescriptorCodec = {
  export() {
    throw Error("unexpected descriptor export");
  },
  import() {
    throw Error("unexpected descriptor import");
  },
  discard() {},
};

interface FixtureOptions {
  launch?: (context: ProcessContext) => void | Promise<void>;
  quiesce?: (filesystem: FilesystemIdentity) => void | Promise<void>;
  /** Releases an exec successor the page staged; a rejection is the exact rollback failure. */
  rollbackSuccessor?: (filesystem: FilesystemIdentity) => void | Promise<void>;
  queued?: (root: WorkerProcessTransport, broker: BrowserProcessBroker) => void;
  capacity?: number;
  programs?: CommandPrograms;
  barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
}
/** Cleanup strictness belongs to the command root, whichever programs it admits. */
const policies = ["byte-backed", "guest"] as const;

async function fixture(options: FixtureOptions = {}) {
  const calls: number[] = [];
  const diagnostics: unknown[] = [];
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = new ExecutableRegistry();
  const launch = (context: ProcessContext) => {
    calls.push(context.pid);
    const pending = options.launch?.(context);
    const handle = { terminate: ready };
    return pending ? pending.then(() => handle) : handle;
  };
  registry.register("/guest", {
    module: executable,
    adapter: "test",
    interruptible: true,
    execution: { kind: "guest", launch },
  });
  const owner = inProcessOwner(options.barrier ? { barrier: options.barrier } : {});
  const broker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    launch,
    reservations: testReservations(),
    processOwnerWorker: owner.source,
    filesystem: spawnableFilesystem({
      connect() {
        throw Error("this control never starts a Worker");
      },
      revoke: ready,
      reap: ready,
      async quiesce(filesystem) {
        await options.quiesce?.(filesystem);
      },
      async stageSuccessor(source) {
        const identity = createFilesystemIdentity(source);
        return {
          identity,
          kernelFds: [],
          publish() {},
          rollback: async () => {
            await options.rollbackSuccessor?.(identity);
          },
        };
      },
    }),
    onProcessAdmission(event) {
      if (event.stage === "queued") options.queued?.(root, broker);
    },
    onError(error) {
      diagnostics.push(error);
    },
  });
  const transport = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity: options.capacity ?? 6,
  });
  const root = {
    ...transport,
    commandTransfer: new SharedArrayBuffer(commandTransferBytes(transport.directory)),
  };
  const filesystem = createFilesystemIdentity();
  const supervisor = await broker.ready();
  await broker.adoptCommandRoot(
    root,
    { memory: [], filesystem, stop: ready },
    options.programs ?? "byte-backed",
  );
  const notices: WorkerProcessMessage[] = [];
  const descriptors = new DescriptorTable();
  const client = (
    transport: WorkerProcessTransport = root,
    overrides: Partial<WorkerProcessClientOptions> = {},
  ) =>
    new WorkerProcessClient({
      transport,
      descriptors,
      codec: noDescriptors,
      postMessage: (message) => notices.push(message),
      ...overrides,
    });
  const host = client();
  /** The in-process owner; it starts with the command root's first host spawn. */
  const ownerWorker = () => owner.workers[0]!;
  /** A host spawn from the command root, as `runCommand` sends it. */
  async function request_(input = request) {
    return broker.commandSpawn(root, host.ownerRequest(root.pid, input));
  }
  /** Host spawn whose launch payload stays between the owner and the page. */
  async function commit(input = request) {
    owner.hold();
    const pid = await request_(input);
    const payload = ownerWorker().payloads.get(pid)!;
    return { pid, payload, transport: payload.transport };
  }
  /** Host spawn, awaited until the page registered the child or settled its refusal. */
  async function spawn(input = request) {
    const child = await commit(input);
    await owner.deliver();
    await broker.admitted(child.pid);
    return child;
  }
  /** A spawn from `source`, a guest image on `transport` whose launch started no Worker. */
  async function guestSpawn(source: WorkerProcessTransport, input = request) {
    const channel = guestChannel(ownerWorker(), source, filesystemOf(source));
    const guest = client(source, { processOwner: channel });
    owner.hold();
    const pid = await guest.spawnAsync(guest.pid, input);
    const payload = ownerWorker().payloads.get(pid)!;
    await owner.deliver();
    await broker.admitted(pid);
    return { pid, payload, transport: payload.transport };
  }
  function close() {
    descriptors.dispose();
    return broker.dispose().catch(() => {});
  }
  return {
    calls,
    diagnostics,
    root,
    broker,
    supervisor,
    spawn,
    commit,
    request: request_,
    guestSpawn,
    owner,
    close,
    client,
    descriptors,
  };
}

function filesystemOf(transport: WorkerProcessTransport): FilesystemIdentity {
  return (transport.data as { filesystem: FilesystemIdentity }).filesystem;
}

async function until(test: () => boolean) {
  const abort = AbortSignal.timeout(5000);
  while (!test()) {
    if (abort.aborted) throw new Error("command scope did not settle");
    await Bun.sleep(0);
  }
}

for (const stage of [
  "between the owner's turns",
  "in flight to the page",
  "queued admission",
] as const) {
  test(`stop while a host spawn is ${stage} launches nothing and cleans up`, async () => {
    let stop: (() => void) | undefined;
    const f = await fixture({
      queued:
        stage === "queued admission" ? (root, broker) => broker.stopCommandRoot(root) : undefined,
      barrier: (step) => {
        if (step !== "prepared" || !stop) return;
        stop();
        stop = undefined;
      },
    });
    try {
      if (stage === "between the owner's turns") stop = () => f.broker.stopCommandRoot(f.root);
      const child = await f.commit().catch(() => undefined);
      if (stage === "in flight to the page") f.broker.stopCommandRoot(f.root);
      expect(stop).toBeUndefined();
      await f.owner.deliver();
      if (child) {
        await f.broker.admitted(child.pid);
        const state = workerProcessState(child.transport);
        await until(() => controlLoad(state.confirmed) === 1);
        // A stop before the commit finds no row to kill; the page's command admission check at
        // receipt refuses the child instead, and that refusal settles as a start failure.
        expect(readOutcome(state.signals.outcome)?.kind).toBe(
          stage === "between the owner's turns" ? "start-failed" : "signaled",
        );
      }
      await until(() => f.broker.checkCommandCleanup(f.root, true));
      await f.broker.retireCommandRoot(f.root);
      expect(f.calls).toEqual([]);
      expect(Array.from(f.supervisor.table.values())).toEqual([]);
    } finally {
      await f.close();
    }
  });
}

for (const location of ["direct rejection", "queued rejection"] as const) {
  test(`command cleanup retains the failed transfer from ${location}`, async () => {
    const fail = new Error("unconfirmed rejected transfer");
    let fenceEntered = false;
    const f = await fixture({
      queued:
        location === "queued rejection"
          ? (root, broker) => broker.stopCommandRoot(root)
          : undefined,
      quiesce: () => {
        fenceEntered = true;
        throw fail;
      },
    });
    try {
      const child = await f.commit();
      if (location === "direct rejection") f.broker.stopCommandRoot(f.root);
      await f.owner.deliver();
      await f.broker.admitted(child.pid);
      await until(() => f.diagnostics.length > 0);
      expect(fenceEntered).toBe(true);
      expect(controlLoad(workerProcessState(child.transport).confirmed)).toBe(0);
      expect(() => f.broker.checkCommandCleanup(f.root, true)).toThrow("transfer cleanup failed");
      expect(f.calls).toEqual([]);
    } finally {
      await f.close();
    }
  });
}

test("a collected process still holds its command until its late adapter handle returns", async () => {
  const entered = Promise.withResolvers<ProcessContext>();
  const release = Promise.withResolvers<void>();
  const f = await fixture({
    launch(context) {
      context.started();
      entered.resolve(context);
      return release.promise;
    },
  });
  try {
    const child = await f.commit();
    const { job } = workerProcessState(child.transport);
    await f.owner.deliver();
    const context = await entered.promise;
    context.exit(0);
    await until(() => controlLoad(workerProcessState(child.transport).confirmed) === 1);
    expect(f.supervisor.waitJob(f.root.pid, job)).toMatchObject({ kind: "exited", code: 0 });
    expect(findDirectoryJob(f.root.directory, job)).toBeUndefined();
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false);
    release.resolve();
    await until(() => f.broker.checkCommandCleanup(f.root, true));
    await f.broker.retireCommandRoot(f.root);
    expect(f.supervisor.get(child.pid)).toBeUndefined();
  } finally {
    release.resolve();
    await f.close();
  }
});

test.each(policies)(
  "a descriptor export failure leaves the command root with nothing to clean up (%s)",
  async (programs) => {
    const f = await fixture({ programs });
    try {
      const stream = () => ({
        kind: "pipe" as const,
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
      });
      for (const fd of [0, 1]) f.descriptors.openAt(fd, stream(), 0n, 0n);
      let exported = false;
      const source = f.client(f.root, {
        codec: {
          ...noDescriptors,
          export() {
            if (exported) throw new Error("second descriptor export failed");
            exported = true;
            return { kind: "retained" };
          },
        },
      });
      // The request describes descriptors without taking references, so a failed description
      // leaves nothing to discard and the owner never sees the spawn.
      expect(() =>
        source.ownerRequest(source.pid, {
          ...request,
          fds: [
            { parent: 0, child: 0 },
            { parent: 1, child: 1 },
          ],
        }),
      ).toThrow("second descriptor export failed");
      expect(f.broker.checkCommandCleanup(f.root, true)).toBe(true);
      expect(f.calls).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test.each(policies)(
  "a rejected exec stages nothing, releases nothing and confirms the source cleanly (%s)",
  async (programs) => {
    const staged: FilesystemIdentity[] = [];
    const f = await fixture({
      programs,
      launch: (context) => {
        context.started();
      },
      rollbackSuccessor: (identity) => {
        staged.push(identity);
      },
    });
    try {
      const child = await f.spawn();
      const message = Promise.withResolvers<Extract<WorkerProcessMessage, { operation: "exec" }>>();
      const source = f.client(child.transport, {
        prepareExec: () => ({}),
        registerRevocation: () => ready,
        postMessage(posted) {
          if (posted.operation !== "exec") throw new Error("expected exec");
          message.resolve(posted);
        },
      });
      const completion = source.exec(child.pid, request);
      const posted = await message.promise;
      const handoff = commandExecTransfer(child.transport);
      if (!handoff) throw new Error("missing scoped exec handoff");
      expect(controlLoad(handoff)).toBe(2);
      void f.broker.rejectRuntimeMessage(posted, child.pid);
      await until(() => readExecCompletion(completion) !== null);
      expect(readExecCompletion(completion)!.result).toBeLessThan(0);
      expect(controlLoad(handoff)).toBe(0);
      expect(staged).toEqual([]);
      expect(f.diagnostics).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test("the leader can exit while an independent child's real retirement fences remain pending", async () => {
  const contexts = new Map<number, ProcessContext>();
  const release = Promise.withResolvers<void>();
  let held: FilesystemIdentity | undefined;
  const f = await fixture({
    launch(context) {
      contexts.set(context.pid, context);
      context.started();
    },
    quiesce(identity) {
      if (identity === held) return release.promise;
    },
  });
  try {
    const leader = await f.spawn();
    const child = await f.guestSpawn(leader.transport);
    held = filesystemOf(child.transport);
    const parent = contexts.get(leader.pid);
    const descendant = contexts.get(child.pid);
    if (!parent || !descendant) throw new Error("missing process adapter");
    const outcome = workerProcessState(leader.transport).jobOutcome;
    parent.exit(17);
    await until(() => readOutcome(outcome)?.code === 17);
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false);
    f.broker.stopCommandRoot(f.root);
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false);
    const childState = workerProcessState(child.transport);
    expect(readOutcome(childState.signals.outcome)).toMatchObject({ kind: "signaled", code: 9 });
    expect(controlLoad(childState.confirmed)).toBe(0);
    release.resolve();
    await until(() => f.broker.checkCommandCleanup(f.root, true));
    await f.broker.retireCommandRoot(f.root);
  } finally {
    release.resolve();
    await f.close();
  }
});
