import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { collectGarbage } from "./collect-garbage.ts";
import type { HostCommand } from "../proc/command.js";
import { controlLoad } from "../proc/control.js";
import { directoryAdmissionVersion, directorySlots } from "../proc/directory.js";
import { readOutcome } from "../proc/outcome.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import { ProcessErrno } from "../proc/types.js";
import { workerProcessState, type WorkerProcessTransport } from "../proc/worker-client.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { MAX_ADMITTED_LANES } from "../vfs/transport/lane-layout.js";
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js";
import {
  ALL_RIGHTS,
  guestRequest,
  ownerVfsFixture,
  until,
  type OwnerVfsFixture,
  type OwnerVfsImage,
} from "./owner-spawn-vfs-fixture.js";
import { useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

// Above collectGarbage's 10 s hang cap, so it, not Bun's 5 s default, decides a failure.
setDefaultTimeout(30_000);
useGlobalWorkerRestore(afterEach);

// §7 owner-spawn checks that need the real kernel: SPAWN_FDS, attachSpawnedLane, procfs and
// the runtime lane ledger, behind the real page broker and process owner.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fixtures: OwnerVfsFixture[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const f of fixtures.splice(0)) await f.dispose();
});

async function fixture(options?: Parameters<typeof ownerVfsFixture>[0]) {
  const f = await ownerVfsFixture(options);
  fixtures.push(f);
  return f;
}

/** A barrier the test arms after the fixture exists. */
function armedBarrier() {
  const arm: { step?: OwnerSpawnStep; run?: () => Promise<void> | void } = {};
  const barrier = (step: OwnerSpawnStep) => (step === arm.step ? arm.run?.() : undefined);
  return { arm, barrier };
}

/** The kernel fd the child got for its fd `fd`, from its launch transport. */
function childKernelFd(transport: WorkerProcessTransport, fd: number): number {
  const binding = transport.bindings.find((entry) => entry.fd === fd);
  if (!binding) throw new Error(`child has no fd ${fd}`);
  return (transport.resources[binding.reference] as { kernelFd: number }).kernelFd;
}

async function read(image: OwnerVfsImage, kernelFd: number, length: number, offset?: bigint) {
  const into = new Uint8Array(length);
  const count = await image.lane.read(kernelFd, into, offset);
  return decoder.decode(into.subarray(0, count));
}

/** The context key of every child the owner asks the kernel to clone fds for. */
function clonedChildren(f: OwnerVfsFixture): number[] {
  const children: number[] = [];
  f.hooks.onRequest = (req) => {
    if (req.type === "spawnFds") children.push(req.childContext);
  };
  return children;
}

async function procPids(image: OwnerVfsImage): Promise<number[]> {
  const entries = await image.lane.readdir("/proc", 1024);
  return entries.flatMap((entry) => {
    const pid = Number(decoder.decode(entry.name as Uint8Array));
    return Number.isInteger(pid) ? [pid] : [];
  });
}

function stampIdle(f: OwnerVfsFixture): boolean {
  try {
    directoryAdmissionVersion(f.root.directory);
    return true;
  } catch {
    return false;
  }
}

/** Kill an orphaned child image and wait until its kernel record is gone. */
async function stopOrphan(f: OwnerVfsFixture, child: OwnerVfsImage) {
  f.supervisor.kill(child.pid, 9);
  child.unwound();
  await until(() => !f.alive(child.identity.contextKey), "the child's kernel exit");
  await f.fs.drain();
}

test("exporter retirement: a child keeps its inherited files and directories after its parent retires", async () => {
  const f = await fixture();
  await f.fs.writeFile("/data", "abcdefghij");
  await f.fs.mkdirp("/dir");
  await f.fs.writeFile("/dir/inside", "in");
  const parent = await f.source();
  await f.inherit(parent, 5, "/data");
  await f.inherit(parent, 6, "/dir", "directory");
  const calls = f.spawnCalls();
  // A sibling that inherits the same descriptions, spawned first.
  const siblingPid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({
      fds: [
        { parent: 5, child: 3 },
        { parent: 6, child: 5 },
      ],
    }),
  );
  const childPid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({
      fds: [
        { parent: 5, child: 3 },
        { parent: 5, child: 4 },
        { parent: 6, child: 5 },
      ],
    }),
  );
  // Both clones rode the owner's authority lane; neither crossed the page's host port.
  expect(f.spawnCalls()).toEqual({ port: calls.port, lane: calls.lane + 2 });
  // The parent retires right after spawn returned, before the page has even launched the child.
  expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  expect(f.alive(parent.identity.contextKey)).toBe(false);
  const child = await f.image(childPid);
  const sibling = await f.image(siblingPid);
  const file = childKernelFd(child.transport, 3);
  // fd 4 aliases fd 3's description: one clone, two child fds.
  expect(childKernelFd(child.transport, 4)).toBe(file);
  const siblingFile = childKernelFd(sibling.transport, 3);
  const childEntry = f.processTable.requireProcess(child.identity.contextKey).fds.require(file);
  const siblingEntry = f.processTable
    .requireProcess(sibling.identity.contextKey)
    .fds.require(siblingFile);
  expect(childEntry.ofd).toBe(siblingEntry.ofd);
  // One offset across the alias and the sibling: each read continues where the last stopped.
  expect(await read(child, file, 3)).toBe("abc");
  expect(await read(sibling, siblingFile, 3)).toBe("def");
  expect(await read(child, childKernelFd(child.transport, 4), 3)).toBe("ghi");
  expect(await child.lane.write(file, encoder.encode("XYZ"), 10n)).toBe(3);
  expect(await f.fs.readText("/data")).toBe("abcdefghijXYZ");
  // The directory: the same OFD in both, and still usable for lookups after the parent left.
  const directory = childKernelFd(child.transport, 5);
  const siblingDirectory = childKernelFd(sibling.transport, 5);
  expect(f.processTable.requireProcess(child.identity.contextKey).fds.require(directory).ofd).toBe(
    f.processTable.requireProcess(sibling.identity.contextKey).fds.require(siblingDirectory).ofd,
  );
  const inside = await child.lane.openAt(directory, "inside", { access: "read" });
  expect(await read(child, inside, 8, 0n)).toBe("in");
  await stopOrphan(f, child);
  // The sibling's references outlive its sibling's exit.
  expect(await read(sibling, siblingFile, 3, 0n)).toBe("abc");
  await stopOrphan(f, sibling);
  expect(f.diagnostics).toEqual([]);
});

test("a sibling listing /proc during the SPAWN_FDS window does not see the staged child", async () => {
  const { arm, barrier } = armedBarrier();
  const f = await fixture({ barrier });
  await f.fs.writeFile("/data", "abc");
  const parent = await f.source();
  const sibling = await f.source();
  await f.inherit(parent, 5, "/data");
  const children = clonedChildren(f);
  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  releases.push(() => release.resolve());
  Object.assign(arm, {
    step: "cloned",
    run: () => {
      parked.resolve();
      return release.promise;
    },
  });
  const spawn = publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ fds: [{ parent: 5, child: 3 }] }),
  );
  await parked.promise;
  const staged = children[0]!;
  // The kernel holds the staged record and its clone, but procfs lists only the owner's published
  // rows: the root and its two running children.
  expect(f.alive(staged)).toBe(true);
  expect((await procPids(sibling)).toSorted()).toEqual(
    [f.root.pid, parent.pid, sibling.pid].toSorted(),
  );
  release.resolve();
  const child = await f.image(await spawn);
  expect(child.identity.contextKey).toBe(staged);
  // Registration publishes the record under the child's task id.
  let listed: number[] = [];
  const deadline = performance.now() + 10_000;
  while (!listed.includes(child.pid) && performance.now() < deadline)
    listed = await procPids(sibling);
  expect(listed).toContain(child.pid);
  expect(f.diagnostics).toEqual([]);
});

test("a child whose parent is killed before page receipt takes its lane from the page reservation", async () => {
  const f = await fixture();
  await f.fs.writeFile("/data", "abc");
  // The page's charges before the parent's grant exists, and after it is gone.
  const settled = f.charges();
  const parent = await f.source();
  await f.inherit(parent, 5, "/data");
  f.owner.hold();
  const childPid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ fds: [{ parent: 5, child: 3 }] }),
  );
  // The parent is killed and its image retired while the launch payload is still in flight.
  // The owner's acknowledgement follows the payload on its FIFO channel, so the parent's
  // physical stop completes only after the page received it.
  const retiring = f.retire(parent);
  await until(() => f.owner.holds("image-settled"), "the owner's retirement");
  await f.owner.deliver();
  expect(await retiring).toMatchObject({ kind: "signaled", code: 9 });
  await f.fs.drain();
  await collectGarbage(() => f.charges() <= settled + 1);
  const lane = await useOrphan(f, childPid, parent, settled);
  // The child retired: the page released its lane, and the ledger charge returns with it.
  await until(() => !f.pageLanes().includes(lane), "the page's lane release");
  await collectGarbage(() => f.charges() <= settled);
  expect(f.charges()).toBeLessThanOrEqual(settled);
  expect(f.diagnostics).toEqual([]);
});

/**
 * Check the orphan's lane and I/O, then stop it. Its references stay in this frame, so the
 * caller can see its lane charge collected. Returns the child's lane id.
 */
async function useOrphan(
  f: OwnerVfsFixture,
  childPid: number,
  parent: OwnerVfsImage,
  settled: number,
): Promise<number> {
  const child = await f.image(childPid);
  // One new lane, charged to the page's ledger after the parent's grant is gone.
  expect(f.charges()).toBe(settled + 1);
  expect(child.identity.laneId).not.toBe(parent.identity.laneId);
  expect(await read(child, childKernelFd(child.transport, 3), 3, 0n)).toBe("abc");
  await stopOrphan(f, child);
  f.forget(child);
  return child.identity.laneId;
}

test("a fatal signal after SPAWN_FDS refuses the spawn and leaves no record, OFD reference, lane or stamp", async () => {
  const { arm, barrier } = armedBarrier();
  const f = await fixture({ barrier });
  await f.fs.writeFile("/data", "abc");
  const parent = await f.source();
  const fd = await f.inherit(parent, 5, "/data");
  const ofd = f.processTable.requireProcess(parent.identity.contextKey).fds.require(fd).ofd;
  const refs = ofd.refCount;
  const slots = directorySlots(f.root.directory).length;
  const lanes = f.pageLanes();
  const children: number[] = [];
  // Page requests carry an id; the owner's authority-lane requests do not.
  const portExits: number[] = [];
  f.hooks.onRequest = (req) => {
    if (req.type === "spawnFds") children.push(req.childContext);
    if ("id" in req && req.type === "exitProcess") portExits.push(req.context);
  };
  let cloned = 0;
  const calls = f.spawnCalls();
  Object.assign(arm, {
    step: "cloned",
    run: () => {
      cloned = ofd.refCount;
      void f.supervisor.kill(parent.pid, 9);
    },
  });
  const refused = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ fds: [{ parent: 5, child: 3 }] }),
  ).then(
    () => 0,
    (error: { errno?: number }) => error.errno,
  );
  // The killed guest stops waiting at once; the owner's rollback settles on its own.
  expect(refused).toBe(ProcessErrno.SRCH);
  expect(children).toHaveLength(1);
  expect(cloned).toBe(refs + 1);
  await until(() => stampIdle(f), "the stamp release");
  // The clone and its rollback exit rode the authority lane; the port carried only the killed
  // parent's own exit.
  expect(f.spawnCalls()).toEqual({ port: calls.port + 1, lane: calls.lane + 2 });
  expect(portExits).toEqual([parent.identity.contextKey]);
  // The stamp goes last, after the rollback exited the clone and dropped its OFD reference.
  expect(f.alive(children[0]!)).toBe(false);
  expect(ofd.refCount).toBeLessThanOrEqual(refs);
  expect(directorySlots(f.root.directory)).toHaveLength(slots);
  // The child never got a lane: the page holds none it did not hold before.
  expect(f.pageLanes().filter((lane) => !lanes.includes(lane))).toEqual([]);
  arm.step = undefined;
  expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  expect(f.diagnostics).toEqual([]);
});

test("a spawned host command writes its redirected stdout through its own connection after its parent retired", async () => {
  const gate = Promise.withResolvers<void>();
  releases.push(() => gate.resolve());
  const command: HostCommand = async (context) => {
    await gate.promise;
    await context.stdout.write(encoder.encode("out\n"));
    return 0;
  };
  const f = await fixture({ command });
  await f.fs.writeFile("/out", "zero\n");
  const parent = await f.source();
  await f.inherit(parent, 5, "/out", "append");
  const attaches: KernelWorkerRequest["type"][] = [];
  const children: number[] = [];
  f.hooks.onRequest = (req) => {
    if (req.type === "spawnFds") children.push(req.childContext);
    if (req.type === "attachLane" || req.type === "attachSpawnedLane") attaches.push(req.type);
  };
  const childPid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ executable: "cmd", argv: ["cmd"], fds: [{ parent: 5, child: 1 }] }),
  );
  await f.broker.admitted(childPid);
  expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  gate.resolve();
  await until(() => children.length === 1 && !f.alive(children[0]!), "the command's exit");
  await f.fs.drain();
  expect(await f.fs.readText("/out")).toBe("zero\nout\n");
  // The page attached the child's one lane at receipt; the command connected to that lane.
  expect(attaches).toEqual(["attachSpawnedLane"]);
  expect(f.diagnostics).toEqual([]);
});

test("a spawn with no inherited fds makes no kernel trip: the page's attach creates its record with its image", async () => {
  const f = await fixture();
  const parent = await f.source();
  // Named apart from its parent, so a record that kept the parent's image would show.
  const executable = "a-created-child";
  f.registerGuest(executable, Promise.resolve());
  const calls = f.spawnCalls();
  const attaches = f.spawnAttaches();
  const published: unknown[] = [];
  const atPublish: { comm: string; cmdline: string }[] = [];
  const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
  f.hooks.onRequest = (req) => {
    if (req.type !== "publishImage") return;
    published.push({ argv: req.argv, exePath: req.exePath });
    // The launch resolves the image only after the attach created the record.
    const image = f.processTable.getProcess(req.context)?.image;
    atPublish.push({ comm: text(image?.comm), cmdline: text(image?.cmdline) });
  };
  const childPid = await parent.client.spawnAsync(
    parent.pid,
    guestRequest({ executable, argv: [executable, "--flag"] }),
  );
  const child = await f.image(childPid);
  await until(() => published.length > 0, "the resolved image");
  f.hooks.onRequest = undefined;
  // The owner's lane served nothing: the spawn returned without waiting on the kernel.
  expect(f.spawnCalls()).toEqual(calls);
  expect(f.spawnAttaches()).toEqual({ adopted: attaches.adopted, created: attaches.created + 1 });
  // The attach carried the requested image; the launch then published the resolved one once.
  expect(atPublish).toEqual([{ comm: executable, cmdline: `${executable}\0--flag\0` }]);
  expect(published).toEqual([{ argv: [executable, "--flag"], exePath: undefined }]);
  // Running keeps the name the attach gave it.
  const record = f.processTable.requireProcess(child.identity.contextKey);
  expect(text(record.image?.comm)).toBe(executable);
  expect(text(record.image?.cmdline)).toBe(`${executable}\0--flag\0`);
  expect(record.taskPid).toBe(childPid);
  await stopOrphan(f, child);
  expect(f.diagnostics).toEqual([]);
});

test("a program name or argument holding a NUL is refused as INVAL, with or without inherited fds", async () => {
  const f = await fixture();
  await f.fs.writeFile("/data", "abc");
  const bare = await f.source();
  const inheriting = await f.source();
  await f.inherit(inheriting, 5, "/data");
  const calls = f.spawnCalls();
  const attaches = f.spawnAttaches();
  const refusal = (parent: typeof bare, request: Parameters<typeof guestRequest>[0]) =>
    parent.client.spawnAsync(parent.pid, guestRequest(request)).then(
      () => 0,
      (error: { errno?: number }) => error.errno,
    );
  // One answer whether the spawn would stage over the kernel lane or create on the page's attach.
  for (const parent of [bare, inheriting]) {
    expect(await refusal(parent, { executable: "bad\0name" })).toBe(ProcessErrno.INVAL);
    expect(await refusal(parent, { argv: ["guest", "a\0b"] })).toBe(ProcessErrno.INVAL);
  }
  expect(f.spawnCalls()).toEqual(calls);
  expect(f.spawnAttaches()).toEqual(attaches);
  for (const parent of [bare, inheriting])
    expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  expect(f.diagnostics).toEqual([]);
});

test("a live descendant still spawns after the directory's template root exited", async () => {
  const f = await fixture();
  // Independent, so the root's exit leaves it running and the directory stays adopted.
  const parentPid = await publishHostSpawn(
    f.rootClient,
    f.root.pid,
    guestRequest({ jobLifetime: "independent" }),
  );
  await f.flush();
  const parent = await f.image(parentPid);
  await f.broker.rootExit(f.root.pid, 0);
  // The root's own filesystem revocation is set now; the child inherits only the runtime's.
  const childPid = await publishHostSpawn(parent.client, parent.pid, guestRequest());
  const child = await f.image(childPid);
  expect(f.alive(child.identity.contextKey)).toBe(true);
  expect(await child.lane.readdir("/", 64)).toBeDefined();
  await stopOrphan(f, child);
  await stopOrphan(f, parent);
  expect(f.diagnostics).toEqual([]);
});

test("a refused attach whose kernel exit fails keeps the clone a cleanup failure", async () => {
  const f = await fixture();
  await f.fs.writeFile("/data", "abc");
  const parent = await f.source();
  await f.inherit(parent, 5, "/data");
  const children = clonedChildren(f);
  const claim = f.processTable.claimSpawned;
  const exit = f.processTable.exitProcess;
  f.processTable.claimSpawned = () => {
    throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test");
  };
  f.processTable.exitProcess = (pid) =>
    children.includes(pid)
      ? Promise.reject(new Error("injected exit failure"))
      : exit.call(f.processTable, pid);
  try {
    const pid = await publishHostSpawn(
      parent.client,
      parent.pid,
      guestRequest({ fds: [{ parent: 5, child: 3 }] }),
    );
    await until(() => String(f.diagnostics).includes("injected exit failure"), "cleanup report");
    const state = workerProcessState(f.owner.workers[0]!.payloads.get(pid)!.transport);
    await until(() => readOutcome(state.signals.outcome) !== null, "the start failure");
    // The clone outlived its rollback, so the refused child may never become waitable.
    expect(f.alive(children[0]!)).toBe(true);
    await f.flush();
    expect(controlLoad(state.confirmed)).toBe(0);
  } finally {
    f.processTable.claimSpawned = claim;
    f.processTable.exitProcess = exit;
    f.hooks.onRequest = undefined;
  }
});

test("a descriptor number SPAWN_FDS cannot carry is refused as BADF before any clone", async () => {
  const f = await fixture();
  await f.fs.writeFile("/data", "abc");
  const parent = await f.source();
  const fd = await f.inherit(parent, 5, "/data");
  const ofd = f.processTable.requireProcess(parent.identity.contextKey).fds.require(fd).ofd;
  const refs = ofd.refCount;
  // Narrowed to int32 this number is exactly `fd`: an occupied slot, but not the one named.
  parent.descriptors.openAt(6, { kind: "directory", handle: 2 ** 32 + fd }, ALL_RIGHTS, ALL_RIGHTS);
  const calls = f.spawnCalls();
  const children: number[] = [];
  f.hooks.onRequest = (req) => {
    if (req.type === "spawnFds") children.push(req.childContext);
  };
  const refused = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ fds: [{ parent: 6, child: 3 }] }),
  ).then(
    () => 0,
    (error: { errno?: number }) => error.errno,
  );
  expect(refused).toBe(ProcessErrno.BADF);
  expect(children).toEqual([]);
  expect(f.spawnCalls()).toEqual(calls);
  expect(ofd.refCount).toBe(refs);
  expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  expect(f.diagnostics).toEqual([]);
});

test("filling all guest lane slots before first owner start does not break later fd-inheriting spawns", async () => {
  const guests: ReturnType<OwnerVfsFixture["fs"]["fork"]>[] = [];
  const f = await fixture({
    beforeStart: async (fs, kernel) => {
      const supervisor = Reflect.get(kernel, "supervisor") as {
        readonly lanes: Map<number, unknown>;
        readonly authorityLanes: Set<number>;
      };
      while (supervisor.lanes.size < MAX_ADMITTED_LANES) {
        guests.push(fs.fork());
        await fs.drain();
      }
      expect(supervisor.lanes.size).toBe(MAX_ADMITTED_LANES);
      expect(supervisor.authorityLanes.size).toBe(0);
    },
  });
  const supervisor = Reflect.get(f.kernel, "supervisor") as {
    readonly lanes: Map<number, unknown>;
    readonly authorityLanes: Set<number>;
  };
  // The owner's authority lane admitted outside the full 30-slot guest table.
  expect(supervisor.authorityLanes.size).toBe(1);
  // Release every temporary guest lane, then inherit a file descriptor through the same owner.
  for (const guest of guests) {
    guest.port.close();
    await f.fs.reapProcess(guest);
  }
  await f.fs.writeFile("/under-pressure", "ok");
  const parent = await f.source();
  await f.inherit(parent, 5, "/under-pressure");
  const childPid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ fds: [{ parent: 5, child: 3 }] }),
  );
  const child = await f.image(childPid);
  expect(await read(child, childKernelFd(child.transport, 3), 2, 0n)).toBe("ok");
  const childExit = f.supervisor.waitForExit(parent.pid, child.pid);
  f.supervisor.kill(child.pid, 9);
  child.unwound();
  expect(await childExit).toMatchObject({ kind: "signaled", code: 9 });
  parent.client.wait(parent.pid, child.pid);
  expect(await f.retire(parent)).toMatchObject({ kind: "signaled", code: 9 });
  expect(f.diagnostics).toEqual([]);
});
