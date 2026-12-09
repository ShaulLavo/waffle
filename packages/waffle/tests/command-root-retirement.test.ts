import { afterEach, expect, spyOn, test } from "bun:test";
import wabt from "wabt";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import type { RootDirectories } from "../browser/process-broker/root-directories.js";
import { directoryProcesses } from "../proc/directory.js";
import { readOutcome } from "../proc/outcome.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import { createRuntime } from "../runtime.js";
import { inProcessOwner } from "./owner-page-helpers.js";

// The public command path: `runtime.run` adopts a command root, spawns its leader through the
// process owner, and retires the root once the command settles, whatever the outcome.

const PROGRAM = "/bin/true";
const fsWorker = new URL("../browser/fs-worker.ts", import.meta.url);
/** A preview1 Worker that supplies the guest's imported `env.memory`. */
const guestWorker = new URL("./fixtures/owner-spawn-start-worker.ts", import.meta.url).href;
const TIMEOUT = 30_000;
const cleanups: (() => Promise<void> | void)[] = [];
/** The prototype `then` at load: no case may leave it patched, even one that timed out. */
const nativeThen = Promise.prototype.then;

/** Own properties a case put on one promise instance; removed even after a timeout. */
const instrumented: (() => void)[] = [];

afterEach(async () => {
  for (const restore of instrumented.splice(0)) restore();
  for (const step of cleanups.splice(0).reverse()) await step();
  expect(Promise.prototype.then).toBe(nativeThen);
});

/**
 * Count every reaction subscribed on `promise` itself. Its own `then` counts direct `.then`,
 * and `.catch` and `.finally`, which look `then` up on the instance, through any reference
 * to it, including one saved before this ran. A foreign `constructor` stops `await` and
 * `Promise.race` from adopting it as a native promise, so they subscribe through `then` too.
 */
function countReactions(promise: Promise<unknown>): () => number {
  let reactions = 0;
  const then = promise.then;
  Reflect.set(promise, "then", function (this: Promise<unknown>, ...args: unknown[]) {
    reactions++;
    return Reflect.apply(then, this, args);
  });
  Reflect.set(promise, "constructor", Object);
  instrumented.push(() => {
    Reflect.deleteProperty(promise, "then");
    Reflect.deleteProperty(promise, "constructor");
  });
  return () => reactions;
}

/** Spins until its Worker is terminated: a leader that is still running when the owner dies. */
const spinWat = `(module
  (import "env" "memory" (memory 1 1))
  (export "memory" (memory 0))
  (func (export "_start") (loop $spin (br $spin))))`;

const SPIN = "/bin/spin";

const trueWat = `(module
  (import "env" "memory" (memory 1 1))
  (export "memory" (memory 0))
  (func (export "_start")))`;

async function compile(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt();
  const module = compiler.parseWat("guest.wat", wat);
  try {
    return new Uint8Array(module.toBinary({}).buffer);
  } finally {
    module.destroy();
  }
}

async function fixture() {
  const refuse = { next: false };
  const owner = inProcessOwner({
    barrier: (step) => {
      if (step !== "prepared" || !refuse.next) return;
      refuse.next = false;
      throw new ProcessError(ProcessErrno.AGAIN, "owner refused the host spawn");
    },
  });
  let broker!: BrowserProcessBroker;
  /** Holds the fault's kernel-lane fence while set, keeping fault teardown pending. */
  const gates: { fence?: Promise<void>; launch?: Promise<void> } = {};
  const runtime = createRuntime({
    workers: { fs: fsWorker, processOwner: owner.source },
    filesystem: { storage: "memory" },
    processHost: (options) => {
      const fence = options.filesystem.fenceSpawnLane;
      if (fence)
        options.filesystem.fenceSpawnLane = async (laneId) => {
          await gates.fence;
          return fence(laneId);
        };
      return (broker = new BrowserProcessBroker(options));
    },
  });
  cleanups.push(() => runtime.dispose());
  const launched: string[] = [];
  runtime.registerAdapter("true", async (context, service) => {
    launched.push(context.request.executable);
    await gates.launch;
    return service.launchWorker(context, {
      worker: guestWorker,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    });
  });
  const source = await compile(trueWat);
  runtime.registerProgram(PROGRAM, { adapter: "true", source });
  await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 });
  const spin = await compile(spinWat);
  runtime.registerProgram(SPIN, { adapter: "true", source: spin });
  await runtime.filesystem.writeFile(SPIN, spin, { mode: 0o755 });
  const run = async () => (await runtime.run(PROGRAM, [])).exit;
  // Warm the process layer so the broker exists before the case under test.
  expect(await run()).toMatchObject({ kind: "exited", code: 0 });
  /** Command roots the broker and the owner still hold. */
  const held = () => {
    const owners = Reflect.get(broker, "owners") as OwnerRoots;
    return {
      directories: Array.from(
        (Reflect.get(broker, "rootDirectories") as RootDirectories).transports(),
      ).length,
      ownerRoots: (Reflect.get(owners, "roots") as Map<number, unknown>).size,
      ownerTemplates: (Reflect.get(owners, "templates") as Map<number, unknown>).size,
      ownerImages: (Reflect.get(owners, "images") as Map<number, unknown>).size,
      hostAttachmentPorts: (Reflect.get(owners.host, "pageAttachmentPorts") as Map<number, unknown>)
        .size,
    };
  };
  const owners = () => Reflect.get(broker, "owners") as OwnerRoots;
  /** True once a command leader has published a normal exit in any adopted root. */
  const leaderExited = () =>
    Array.from((Reflect.get(broker, "rootDirectories") as RootDirectories).transports()).some(
      (root) =>
        Array.from(directoryProcesses(root.directory)).some(
          (state) =>
            state.pid !== root.pid && readOutcome(state.signals.outcome)?.kind === "exited",
        ),
    );
  /** Registration and request holds; the authority lane's own hold lives as long as the owner. */
  const ownerBackings = () =>
    Array.from(
      (Reflect.get(owners().host, "ownerBackings") as Map<PropertyKey, unknown>).keys(),
    ).filter((key) => typeof key !== "symbol").length;
  return {
    runtime,
    owner,
    refuse,
    run,
    held,
    ownerBackings,
    launched,
    gates,
    owners,
    leaderExited,
  };
}

const none = {
  directories: 0,
  ownerRoots: 0,
  ownerTemplates: 0,
  ownerImages: 0,
  hostAttachmentPorts: 0,
};

async function expectRetired(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  expect(f.held()).toEqual(none);
  await until(() => f.ownerBackings() === 0, "owner registration releases");
  // A command image's request area is returned once the owner settles the image.
  const host = f.owners().host;
  expect((Reflect.get(host, "commandAreas") as Map<number, unknown>).size).toBe(0);
}

test(
  "a host spawn the owner refuses still retires its adopted command root",
  async () => {
    const f = await fixture();
    await expectRetired(f);
    f.refuse.next = true;
    // Not `expect().rejects`: its nested wait delivers no Worker messages, so retirement stalls.
    const refused = await f.runtime.run(PROGRAM, []).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProcessError);
    await expectRetired(f);
    // The runtime still runs commands afterwards.
    expect(await f.run()).toMatchObject({ kind: "exited", code: 0 });
    await expectRetired(f);
  },
  TIMEOUT,
);

test(
  "an owner fault settles a running command and leaves the page filesystem usable",
  async () => {
    const f = await fixture();
    const command = f.runtime.run(SPIN, []).then(
      () => undefined,
      (error: unknown) => error,
    );
    await until(() => f.launched.includes(SPIN), "the leader's launch");
    f.owner.workers[0]!.fail();
    // Not `expect().rejects`: its nested wait delivers no Worker messages.
    expect(await command).toMatchObject({ name: "ProcessOwnerFault" });
    // Teardown retired the command root and cleared every owner registration for it.
    await expectRetired(f);
    // The filesystem outlives the process layer.
    await f.runtime.filesystem.writeFile("/after-fault", "ok");
    expect(await f.runtime.filesystem.readText("/after-fault")).toBe("ok");
  },
  TIMEOUT,
);

test(
  "a healthy runtime keeps no fault subscription per command",
  async () => {
    const f = await fixture();
    const teardown = Reflect.get(f.owners(), "faultTeardown") as PromiseWithResolvers<unknown>;
    const reactions = countReactions(teardown.promise);
    for (let i = 0; i < 4; i++) expect(await f.run()).toMatchObject({ kind: "exited", code: 0 });
    expect(reactions()).toBe(0);
  },
  TIMEOUT,
);

test(
  "a leader that exits normally while fault teardown is pending still rejects",
  async () => {
    const f = await fixture();
    const fence = Promise.withResolvers<void>();
    const launch = Promise.withResolvers<void>();
    f.gates.fence = fence.promise;
    f.gates.launch = launch.promise;
    let settled = false;
    const command = f.runtime.run(PROGRAM, []).then(
      (result) => result,
      (error: unknown) => error,
    );
    void command.finally(() => (settled = true));
    await until(() => f.launched.length === 2, "the leader's launch");
    f.owner.workers[0]!.fail();
    expect(f.owners().fault()).toBeDefined();
    // The page has the fault; teardown waits on the held fence while the leader runs and exits.
    launch.resolve();
    let parked = false;
    const settledTeardown = f.owners().faultSettled.bind(f.owners());
    const faultSettled = spyOn(f.owners(), "faultSettled").mockImplementation(() => {
      parked = true;
      return settledTeardown();
    });
    await until(() => settled || (parked && f.leaderExited()), "the leader's exit");
    fence.resolve();
    expect(await command).toMatchObject({ name: "ProcessOwnerFault" });
    await expectRetired(f);
    faultSettled.mockRestore();
  },
  TIMEOUT,
);

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
