import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import wabt from "wabt";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import { directoryAdmissionVersion, directoryState } from "../proc/directory.js";
import { claimOutcome } from "../proc/outcome.js";
import type { OwnerImage, OwnerSpawnStep } from "../proc/owner/spawn.js";
import { requestSignal } from "../proc/signals.js";
import { createRuntime } from "../runtime.js";
import { inProcessOwner, type InProcessOwnerWorker } from "./owner-page-helpers.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

// §7 spawn barriers for a spawn issued while the parent is still starting: from a Wasm start
// section, which runs during instantiation, before the worker commits entry (`markStarted`).
// A spawn from `_start` runs after that commit and is the started control. The guests run in
// real preview1 Workers; the production owner runs in-process on the page with barriers. The
// guests import their memory, since only an imported memory is bound during instantiation, and
// re-export it for the worker's entry.

const PARENT = "/bin/start-spawn";
const CHILD = "/bin/start-spawn-true";
const fsWorker = new URL("../browser/fs-worker.ts", import.meta.url);
/** A preview1 Worker that supplies the guest's imported `env.memory`. */
const guestWorker = new URL("./fixtures/owner-spawn-start-worker.ts", import.meta.url).href;
const TIMEOUT = 30_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("");
}

type Entry = "start-section" | "_start";

/**
 * The parent spawns the child once, waits for its job, and traps unless the spawn and the
 * child succeeded. `entry` picks where the spawn runs.
 */
function parentWat(entry: Entry): string {
  const request = JSON.stringify({
    executable: CHILD,
    argv: [CHILD],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  });
  const startSection = entry === "start-section" ? "(start $spawn)" : "";
  const entryBody = entry === "_start" ? "(call $spawn)" : "";
  return `(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_proc" "spawn" (func $spawn_child (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (import "env" "memory" (memory 1 1))
  (export "memory" (memory 0))
  (data (i32.const 64) "${data(request)}")
  (func $spawn (local $pid i32)
    (local.set $pid (call $spawn_child (i32.const 64) (i32.const ${request.length})))
    (if (i32.le_s (local.get $pid) (i32.const 0))
      (then (call $exit (i32.sub (i32.const 100) (local.get $pid))) unreachable))
    (loop $wait
      (br_if $wait (i32.eq
        (call $wait_job (call $job_of (local.get $pid)) (i32.const 0) (i32.const 16))
        (i32.const -27))))
    (if (i64.ne (i64.load (i32.const 16)) (i64.const 0)) (then unreachable)))
  ${startSection}
  (func (export "_start") ${entryBody}))`;
}

const childWat = `(module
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

/**
 * The one registered guest image with a lane: the parent, while its child is unlaunched. The
 * host spawn of the parent itself runs before any guest image exists.
 */
function parentImage(owner: InProcessOwnerWorker): OwnerImage | undefined {
  const images = Reflect.get(owner.service, "images") as Map<number, OwnerImage>;
  const guests = Array.from(images.values()).filter((image) => image.lane !== undefined);
  if (guests.length > 1) throw new Error(`expected one guest image, found ${guests.length}`);
  return guests[0];
}

interface Kill {
  directory?: SharedArrayBuffer;
  parentPid?: number;
}

/** SIGKILL the parent from inside the owner's turn, as a racing `kill` would land. */
function killParent(owner: InProcessOwnerWorker, kill: Kill): void {
  const image = parentImage(owner);
  if (!image || kill.parentPid !== undefined) return;
  kill.directory = image.handle.directory;
  kill.parentPid = image.handle.pid;
  const signals = directoryState(image.handle).signals;
  claimOutcome(signals.outcome, { kind: "signaled", code: 9 });
  requestSignal(signals, 9);
}

async function fixture(entry: Entry, at?: OwnerSpawnStep) {
  const kill: Kill = {};
  const owner = inProcessOwner({
    barrier: (step) => {
      if (step === at) killParent(owner.workers[0]!, kill);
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
  runtime.registerAdapter("start-spawn", (context, service) => {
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
  for (const [path, source] of [
    [PARENT, await compile(parentWat(entry))],
    [CHILD, await compile(childWat)],
  ] as const) {
    runtime.registerProgram(path, { adapter: "start-spawn", source });
    await runtime.filesystem.writeFile(path, source);
  }
  const result = await runtime.run(PARENT, []);
  const worker = owner.workers[0]!;
  const owners = Reflect.get(broker, "owners") as OwnerRoots;
  const receipts = () => owners.receipts.size;
  /** Launch payloads of the parent's children; the parent's own host spawn posts one too. */
  const children = () =>
    Array.from(worker.payloads.values()).flatMap((payload) =>
      payload.request.argv[0] === CHILD ? [payload.transport.pid] : [],
    );
  return { result, worker, kill, broker, launched, receipts, children };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The checks every case ends with: the page settled every receipt and the stamp is idle. */
async function expectSettled(f: Fixture) {
  await until(() => f.receipts() === 0, "the page receipt");
  if (f.kill.directory) expect(() => directoryAdmissionVersion(f.kill.directory!)).not.toThrow();
}

for (const entry of ["start-section", "_start"] as const) {
  test(
    `a spawn from ${entry} returns a registered child that the parent reaps`,
    async () => {
      const f = await fixture(entry);
      expect(f.result.exit).toMatchObject({ kind: "exited", code: 0 });
      // The guest traps unless its wait reaped the child's exit 0: the page registered the child.
      expect(f.children()).toHaveLength(1);
      expect(f.launched).toEqual([PARENT, CHILD]);
      await expectSettled(f);
    },
    TIMEOUT,
  );

  for (const step of ["prepared", "cloned"] as const)
    test(
      `a fatal signal at the ${step} barrier of a spawn from ${entry} refuses it and leaves nothing`,
      async () => {
        const f = await fixture(entry, step);
        expect(f.kill.parentPid).toBeDefined();
        expect(f.result.exit).toMatchObject({ kind: "signaled", code: 9 });
        // C's recheck refused: no launch payload, so no child row ever reached the page.
        expect(f.children()).toEqual([]);
        expect(f.launched).toEqual([PARENT]);
        await expectSettled(f);
      },
      TIMEOUT,
    );

  test(
    `a fatal signal after the commit of a spawn from ${entry} still admits the child`,
    async () => {
      const f = await fixture(entry, "committed");
      expect(f.kill.parentPid).toBeDefined();
      expect(f.result.exit).toMatchObject({ kind: "signaled", code: 9 });
      // The spawn linearized before the signal: the page receives the child it committed and
      // either launches it or adopts it unlaunched; either way the receipt settles.
      expect(f.children()).toHaveLength(1);
      expect([[PARENT], [PARENT, CHILD]]).toContainEqual(f.launched);
      await expectSettled(f);
    },
    TIMEOUT,
  );
}
