import { afterEach, expect, test } from "bun:test";
import wabt from "wabt";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import type { RootDirectories } from "../browser/process-broker/root-directories.js";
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
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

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
  const runtime = createRuntime({
    workers: { fs: fsWorker, processOwner: owner.source },
    filesystem: { storage: "memory" },
    processHost: (options) => (broker = new BrowserProcessBroker(options)),
  });
  cleanups.push(() => runtime.dispose());
  const launched: string[] = [];
  runtime.registerAdapter("true", (context, service) => {
    launched.push(context.request.executable);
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
  await runtime.filesystem.writeFile(PROGRAM, source);
  const spin = await compile(spinWat);
  runtime.registerProgram(SPIN, { adapter: "true", source: spin });
  await runtime.filesystem.writeFile(SPIN, spin);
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
      ownerImages: (Reflect.get(owners, "images") as Map<number, unknown>).size,
    };
  };
  return { runtime, owner, refuse, run, held, launched };
}

const none = { directories: 0, ownerRoots: 0, ownerImages: 0 };

test(
  "R1 #6: a host spawn the owner refuses still retires its adopted command root",
  async () => {
    const f = await fixture();
    expect(f.held()).toEqual(none);
    f.refuse.next = true;
    // Not `expect().rejects`: its nested wait delivers no Worker messages, so retirement stalls.
    const refused = await f.runtime.run(PROGRAM, []).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProcessError);
    expect(f.held()).toEqual(none);
    // The runtime still runs commands afterwards.
    expect(await f.run()).toMatchObject({ kind: "exited", code: 0 });
    expect(f.held()).toEqual(none);
  },
  TIMEOUT,
);

test(
  "R1 #1: an owner fault settles a running command and leaves the page filesystem usable",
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
    // The teardown retired the command root; the dead owner's own maps go with the broker.
    expect(f.held().directories).toBe(0);
    // The filesystem outlives the process layer.
    await f.runtime.filesystem.writeFile("/after-fault", "ok");
    expect(await f.runtime.filesystem.readText("/after-fault")).toBe("ok");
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
