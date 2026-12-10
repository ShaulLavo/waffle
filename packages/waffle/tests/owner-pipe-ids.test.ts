import { afterEach, expect, test } from "bun:test";
import {
  AttachmentJoins,
  type AttachmentJoinsHost,
} from "../browser/process-broker/spawn-attachments.js";
import type { AttachmentPortMessage, SpawnAttachment } from "../proc/owner/attachment.js";
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.js";

const doorbell = () => new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
import { OwnerPipeDirectory } from "../proc/owner/pipe-directory.js";
import { NamedPipeFence, OwnerFaulted } from "../proc/owner/pipe-fence.js";
import type { OwnerImage } from "../proc/owner/spawn.js";
import { claimOutcome } from "../proc/outcome.js";
import { directoryState } from "../proc/directory.js";
import { PipeController, PipePublicationRegistry } from "../proc/pipes.js";
import { pipeSharedHandle, SharedPipe } from "../proc/pipe/shared-pipe.js";
import { ProcessErrno } from "../proc/types.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";

/** Outcomes, not durations: the cap only turns a hang into a failure. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const attachment = (tag: string): SpawnAttachment => ({ entries: [], data: { tag } });

/** One image's join with a guest end that posts as the attachment port would. */
function joinFixture(overrides: Partial<AttachmentJoinsHost> = {}) {
  const state = {
    announced: 0,
    attached: 0,
    published: 0,
    rootLive: true,
    settled: [] as number[],
  };
  const forwarded: Array<[number, number, string]> = [];
  const reports: unknown[] = [];
  const attached: unknown[] = [];
  const joins = new AttachmentJoins({
    attachPipe: (handle) => {
      attached.push(handle);
      return "accepted";
    },
    rootLive: () => state.rootLive,
    forward: (image, seq, disposition) => forwarded.push([image, seq, disposition]),
    announced: () => state.announced,
    attached: () => state.attached,
    published: () => state.published,
    settlePorts: (key) => state.settled.push(key),
    report: (error) => reports.push(error),
    ...overrides,
  });
  const channel = new MessageChannel();
  cleanups.push(() => {
    joins.releaseAll(new Error("test over"));
    channel.port2.close();
  });
  joins.open(7, 1, channel.port1);
  const post = (message: AttachmentPortMessage) => channel.port2.postMessage(message);
  return { joins, state, forwarded, reports, attached, post };
}

test("an attachment that arrives before its payload is stored, then claimed", async () => {
  const f = joinFixture();
  f.state.published = 1;
  f.post({ type: "attach", id: 1, attachment: attachment("one") });
  await until(() => Reflect.get(f.joins, "joins").get(7).portThrough === 1, "the attach");
  expect(await f.joins.payload(7, 1, true)).toEqual(attachment("one"));
});

test("a payload that waits is resolved by its attachment", async () => {
  const f = joinFixture();
  f.state.published = 1;
  const waiting = f.joins.payload(7, 1, true);
  f.post({ type: "attach", id: 1, attachment: attachment("late") });
  expect(await waiting).toEqual(attachment("late"));
});

test("a refused request's attachment, early or late, is discarded", async () => {
  const f = joinFixture();
  f.state.published = 2;
  f.joins.refused(7, 1);
  f.post({ type: "attach", id: 1, attachment: attachment("refused") });
  f.post({ type: "attach", id: 2, attachment: attachment("next") });
  expect(await f.joins.payload(7, 2, true)).toEqual(attachment("next"));
  const join = Reflect.get(f.joins, "joins").get(7);
  expect(join.state).toBe("open");
  expect(join.stored.size).toBe(0);
});

test("an attachment posted after the owner settled the image is a stray, not a violation", async () => {
  const f = joinFixture();
  f.state.published = 1;
  f.joins.ownerSettled(7);
  f.post({ type: "attach", id: 1, attachment: attachment("stray") });
  await until(() => Reflect.get(f.joins, "joins").get(7).portThrough === 1, "the stray");
  const join = Reflect.get(f.joins, "joins").get(7);
  expect(join.state).toBe("open");
  expect(join.stored.size).toBe(0);
});

test("a withdrawn request leaves nothing stored and moves the port on", async () => {
  const f = joinFixture();
  f.state.published = 2;
  f.post({ type: "attach", id: 1, attachment: attachment("withdrawn") });
  f.post({ type: "withdrawn", id: 1 });
  f.post({ type: "attach", id: 2, attachment: attachment("two") });
  expect(await f.joins.payload(7, 2, true)).toEqual(attachment("two"));
  expect(Reflect.get(f.joins, "joins").get(7).stored.size).toBe(0);
});

test("an attachment refused after it arrived is dropped at once, with no later request", async () => {
  const f = joinFixture();
  f.state.published = 1;
  f.post({ type: "attach", id: 1, attachment: attachment("refused") });
  await until(() => Reflect.get(f.joins, "joins").get(7).stored.size === 1, "the stored attach");
  f.joins.refused(7, 1);
  expect(Reflect.get(f.joins, "joins").get(7).stored.size).toBe(0);
});

for (const [name, first, second, published] of [
  ["outside the publication window", 3, undefined, 1],
  ["out of order", 2, 1, 2],
  ["repeated", 1, 1, 1],
] as const) {
  test(`an attachment ${name} breaks the protocol and refuses what waits`, async () => {
    const f = joinFixture();
    f.state.published = published;
    const waiting = f.joins.payload(7, published, true).catch((error: unknown) => error);
    f.post({ type: "attach", id: first, attachment: attachment("a") });
    if (second !== undefined) f.post({ type: "attach", id: second, attachment: attachment("b") });
    await until(() => Reflect.get(f.joins, "joins").get(7)?.state !== "open", "the violation");
    // Only a violation that passed a waiting payload refuses it; the window case refuses later.
    const refused = await f.joins.payload(7, published + 1, true).catch((error: unknown) => error);
    expect(refused).toMatchObject({ errno: ProcessErrno.INVAL });
    void waiting;
  });
}

test("a payload whose attachment the port skipped is refused when id N+1 arrives", async () => {
  const f = joinFixture();
  f.state.published = 2;
  const waiting = f.joins.payload(7, 1, true).catch((error: unknown) => error);
  f.post({ type: "attach", id: 2, attachment: attachment("two") });
  expect(await waiting).toMatchObject({ errno: ProcessErrno.INVAL });
});

test("a burst of attachments resolves each payload in order", async () => {
  const f = joinFixture();
  f.state.published = 50;
  for (let id = 1; id <= 50; id++) f.post({ type: "attach", id, attachment: attachment(`${id}`) });
  for (let id = 1; id <= 50; id++)
    expect(await f.joins.payload(7, id, true)).toEqual(attachment(`${id}`));
});

test("the join releases only after the stop, the owner, the waiters and every counted notice", async () => {
  const f = joinFixture();
  f.state.published = 1;
  f.state.announced = 1;
  const waiting = f.joins.payload(7, 1, true);
  f.joins.ownerSettled(7);
  f.joins.stopSettled(7);
  expect(f.joins.has(7)).toBe(true);
  f.post({ type: "attach", id: 1, attachment: attachment("one") });
  await waiting;
  expect(f.joins.has(7)).toBe(true);
  // The counted notice is still on the port: the join waits for it.
  f.post({ type: "pipe", handle: { id: "p" } });
  await until(() => !f.joins.has(7), "the release");
  expect(f.forwarded).toEqual([[7, 1, "accepted"]]);
  expect(f.state.settled).toEqual([7]);
});

for (const missing of ["stop", "owner"] as const) {
  test(`the join stays open without the ${missing} settling`, async () => {
    const f = joinFixture();
    if (missing !== "stop") f.joins.stopSettled(7);
    if (missing !== "owner") f.joins.ownerSettled(7);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.joins.has(7)).toBe(true);
  });
}

test("a notice posted and never counted does not hold the join", async () => {
  const f = joinFixture();
  f.post({ type: "pipe", handle: { id: "p" } });
  await until(() => f.forwarded.length === 1, "the notice");
  f.joins.ownerSettled(7);
  f.joins.stopSettled(7);
  expect(f.joins.has(7)).toBe(false);
});

test("an inflated announced count ends at the loss backstop with a report", async () => {
  const f = joinFixture({ lossMs: 5 });
  f.state.announced = 3;
  f.joins.ownerSettled(7);
  f.joins.stopSettled(7);
  await until(() => !f.joins.has(7), "the backstop");
  expect(String(f.reports[0])).toContain("attachment port lost for image 7");
});

test("a notice under a released root is rejected without touching the page broker", async () => {
  const f = joinFixture();
  f.state.rootLive = false;
  f.post({ type: "pipe", handle: { id: "p" } });
  await until(() => f.forwarded.length === 1, "the notice");
  expect(f.forwarded).toEqual([[7, 1, "rejected"]]);
  expect(f.attached).toEqual([]);
});

test("a notice whose attach throws is rejected, and the image keeps its join", async () => {
  const f = joinFixture({
    attachPipe: () => {
      throw new Error("malformed handle");
    },
  });
  f.post({ type: "pipe", handle: "not a handle" });
  await until(() => f.forwarded.length === 1, "the notice");
  expect(f.forwarded).toEqual([[7, 1, "rejected"]]);
  expect(f.joins.has(7)).toBe(true);
});

test("fault or disposal refuses what waits, even a join holding only a stored attachment", async () => {
  const f = joinFixture();
  f.state.published = 2;
  f.post({ type: "attach", id: 1, attachment: attachment("stored") });
  await until(() => Reflect.get(f.joins, "joins").get(7).stored.size === 1, "the store");
  const waiting = f.joins.payload(7, 2, true).catch((error: unknown) => error);
  const failure = new Error("owner faulted");
  f.joins.releaseAll(failure);
  expect(await waiting).toBe(failure);
  expect(f.joins.size).toBe(0);
  expect(f.state.settled).toEqual([7]);
  await expect(f.joins.payload(7, 1, true)).rejects.toMatchObject({ errno: ProcessErrno.SRCH });
  // A payload that needs no attachment still passes once the join is gone.
  expect(await f.joins.payload(7, 3, false)).toBeUndefined();
});

/** The timers `body` starts, counted by wrapping setTimeout while it runs. */
function timersDuring<T>(body: () => T): { result: T; timers: number } {
  const original = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers++;
    return original(...args);
  }) as typeof setTimeout;
  try {
    return { result: body(), timers };
  } finally {
    globalThis.setTimeout = original;
  }
}

const join7 = (f: ReturnType<typeof joinFixture>) => Reflect.get(f.joins, "joins").get(7);

test("a stop with nothing outstanding terminates at once, with no wait and no timer", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, announced: 1, published: 1 });
  f.post({ type: "attach", id: 1, attachment: attachment("one") });
  f.post({ type: "pipe", handle: { id: "p" } });
  await until(() => join7(f).dispatched === 1, "the notice");
  const { result, timers } = timersDuring(() => f.joins.drain(7, 60_000));
  expect(result).toBeUndefined();
  expect(timers).toBe(0);
  f.joins.terminated(7);
  expect(join7(f).abandoned).toBeUndefined();
  expect(await f.joins.payload(7, 1, true)).toEqual(attachment("one"));
});

test("an unfenced stop gets no drain, even with counted messages missing", () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, announced: 1 });
  const { result, timers } = timersDuring(() => f.joins.drain(7, 0));
  expect(result).toBeUndefined();
  expect(timers).toBe(0);
});

test("a drain ends when the counted attachment and notice arrive, well before its cap", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, announced: 1, published: 1 });
  const waiting = f.joins.payload(7, 1, true);
  const draining = f.joins.drain(7, 60_000);
  expect(draining).toBeInstanceOf(Promise);
  f.post({ type: "attach", id: 1, attachment: attachment("one") });
  f.post({ type: "pipe", handle: { id: "p" } });
  await draining;
  f.joins.terminated(7);
  expect(await waiting).toEqual(attachment("one"));
  expect(f.forwarded).toEqual([[7, 1, "accepted"]]);
  expect(join7(f).drain).toBeUndefined();
});

test("a drain waits only for what the image counted before it began", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, published: 1 });
  const draining = f.joins.drain(7, 60_000)!;
  // The stopping image counts another attachment while the drain waits; its request is
  // refused, since a fenced image can no longer have one admitted.
  f.state.attached = 2;
  f.joins.refused(7, 2);
  f.post({ type: "attach", id: 1, attachment: attachment("one") });
  await draining;
  expect(join7(f).portThrough).toBe(1);
});

test("a drain that runs out refuses the missing ids at once, without the loss backstop", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 2, announced: 1, published: 1 });
  const waiting = f.joins.payload(7, 1, true).catch((error: unknown) => error);
  await f.joins.drain(7, 5);
  // The Worker is terminated here; then what it counted and never delivered is refused.
  f.joins.terminated(7);
  expect(await waiting).toMatchObject({ errno: ProcessErrno.SRCH });
  await expect(f.joins.payload(7, 2, true)).rejects.toMatchObject({ errno: ProcessErrno.SRCH });
  // A late delivery of a refused id is dropped, not a protocol break.
  f.post({ type: "attach", id: 1, attachment: attachment("late") });
  await until(() => join7(f).portThrough === 1, "the late attach");
  expect(join7(f).state).toBe("open");
  expect(join7(f).stored.size).toBe(0);
  // The missing notice no longer holds the join: it releases now, not after 60 s.
  f.joins.ownerSettled(7);
  f.joins.stopSettled(7);
  expect(f.joins.has(7)).toBe(false);
  expect(f.reports).toEqual([]);
});

test("a protocol violation ends a drain that waits only for attachments", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, published: 1 });
  const draining = f.joins.drain(7, 60_000)!;
  // A malformed id breaks the port without moving it on, so nothing more can arrive.
  f.post({ type: "attach", id: 0, attachment: attachment("malformed") });
  await draining;
  expect(join7(f).state).not.toBe("open");
  expect(join7(f).drain).toBeUndefined();
});

test("a violated join's drain still waits for its counted pipe notice and ends on its delivery", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, announced: 1, published: 1 });
  const draining = f.joins.drain(7, 60_000)!;
  f.post({ type: "attach", id: 0, attachment: attachment("malformed") });
  await until(() => join7(f).state === "violated", "the violation");
  // No attachment is joined any more, but the counted notice still is.
  expect(join7(f).drain).toBeDefined();
  f.post({ type: "pipe", handle: { id: "p" } });
  await draining;
  expect(f.forwarded).toEqual([[7, 1, "accepted"]]);
});

test("a violated join whose counted notice never arrives releases at its stop, not at the backstop", async () => {
  const f = joinFixture();
  Object.assign(f.state, { attached: 1, announced: 1, published: 1 });
  f.post({ type: "attach", id: 0, attachment: attachment("malformed") });
  await until(() => join7(f).state === "violated", "the violation");
  const draining = f.joins.drain(7, 5);
  expect(draining).toBeInstanceOf(Promise);
  await draining;
  f.joins.terminated(7);
  f.joins.ownerSettled(7);
  f.joins.stopSettled(7);
  expect(f.joins.has(7)).toBe(false);
  expect(f.reports).toEqual([]);
});

/** An owner image on a real directory row, with its own lane and root pipe directory. */
function fenceFixture() {
  const transport = createWorkerProcessTransport();
  const lane = allocateOwnerRequestArea();
  const guest = new OwnerRequestLane(lane, doorbell());
  const pipeDirectory = new OwnerPipeDirectory();
  const image = {
    key: 3,
    root: { pipeDirectory },
    handle: { directory: transport.directory, slot: transport.slot, pid: transport.pid },
    retired: false,
  } as unknown as OwnerImage;
  const host = { received: 0 as number | undefined, faulted: false };
  // The backstop is out of reach: every proceed and refusal comes from a real wake.
  const fence = new NamedPipeFence({
    received: () => host.received,
    faulted: () => host.faulted,
    recheckMs: 60_000,
  });
  const pipe = new PipeController({ relay: "manual" });
  const end = pipe.retain(transport.pid, "read");
  cleanups.push(() => {
    end.close();
    pipe.dispose();
  });
  const register = () => pipeDirectory.register(pipeSharedHandle(end.handle()));
  /** Another registered pipe of the same root. */
  const other = () => {
    const second = new PipeController({ relay: "manual" });
    const secondEnd = second.retain(transport.pid, "read");
    cleanups.push(() => {
      secondEnd.close();
      second.dispose();
    });
    pipeDirectory.register(pipeSharedHandle(secondEnd.handle()));
    return secondEnd.handle().id;
  };
  return {
    other,
    pipeDirectory,
    transport,
    guest,
    view: new OwnerLaneView(lane),
    image,
    host,
    fence,
    id: end.handle().id,
    register,
  };
}

test("the fence passes a request naming only registered pipes at once", async () => {
  const f = fenceFixture();
  f.register();
  await f.fence.wait(f.image, f.view, [f.id]);
});

test("a name the page never counted a notice for is refused at once", async () => {
  const f = fenceFixture();
  await expect(f.fence.wait(f.image, f.view, [f.id])).rejects.toMatchObject({
    errno: ProcessErrno.BADF,
  });
});

test("a request from an image whose retirement the page processed is refused as gone", async () => {
  const f = fenceFixture();
  f.host.received = undefined;
  await expect(f.fence.wait(f.image, f.view, [f.id])).rejects.toMatchObject({
    errno: ProcessErrno.SRCH,
  });
});

test("a named pipe retired during the wait refuses it, while another name is still held", async () => {
  const f = fenceFixture();
  const retiring = f.other();
  // `f.id` is still in flight: the image counted a notice the page has not dispatched.
  f.guest.announce();
  let settled = false;
  const waiting = f.fence.wait(f.image, f.view, [retiring, f.id]).then(
    () => "proceed",
    (error: unknown) => error,
  );
  void waiting.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 5));
  // An unrelated retirement leaves the wait alone.
  f.fence.retired(f.pipeDirectory, "unrelated");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(settled).toBe(false);
  f.pipeDirectory.retire(retiring);
  f.fence.retired(f.pipeDirectory, retiring);
  expect(await waiting).toMatchObject({ errno: ProcessErrno.BADF });
  // The wait is over: the fence keeps nothing for it.
  expect(Reflect.get(f.fence, "active").size).toBe(0);
});

for (const terminal of ["registered", "rejected", "fault", "retired", "exit"] as const) {
  test(`a waiting fence ends on its ${terminal} terminal without the backstop`, async () => {
    const f = fenceFixture();
    f.guest.announce();
    const waiting = f.fence.wait(f.image, f.view, [f.id]).then(
      () => "proceed",
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (terminal === "registered") f.register();
    if (terminal === "rejected") f.host.received = 1;
    if (terminal === "fault") f.host.faulted = true;
    if (terminal === "retired") f.host.received = undefined;
    if (terminal === "exit")
      claimOutcome(directoryState(f.image.handle).signals.outcome, { kind: "exited", code: 0 });
    f.fence.changed();
    const outcome = await waiting;
    if (terminal === "registered") expect(outcome).toBe("proceed");
    if (terminal === "rejected") expect(outcome).toMatchObject({ errno: ProcessErrno.BADF });
    if (terminal === "fault") expect(outcome).toBeInstanceOf(OwnerFaulted);
    if (terminal === "retired" || terminal === "exit")
      expect(outcome).toMatchObject({ errno: ProcessErrno.SRCH });
  });
}

test("each guest wrapper of one lane publishes the next id after the last one", () => {
  const area = allocateOwnerRequestArea();
  const bell = doorbell();
  const first = new OwnerRequestLane(area, bell);
  const owner = new OwnerLaneView(area);
  const id = first.publish(new Uint8Array([1]));
  expect(owner.claim()?.id).toBe(id);
  owner.complete(id, 0);
  // A second client on the same image, as a page test client and its Worker share one lane.
  const second = new OwnerRequestLane(area, bell);
  expect(second.nextId).toBe(id + 1);
  expect(second.publish(new Uint8Array([1]))).toBe(id + 1);
});

test("a reservation is the child's hold until it is bound or released", () => {
  const registry = new PipePublicationRegistry();
  for (const pid of [1, 2, 3]) registry.registerProcess(pid);
  const pipe = new PipeController({ relay: "manual", registry });
  const reader = pipe.retain(1, "read");
  cleanups.push(() => {
    reader.close();
    pipe.dispose();
  });
  const shared = new SharedPipe(pipeSharedHandle(reader.handle()));
  const reservation = shared.reserve(2, "read");
  const holds = () => shared.holds(2, reservation.mode, reservation.slot, reservation.incarnation);
  expect(holds()).toBe(true);
  // A hold for another mode, slot or incarnation is not this one.
  expect(shared.holds(2, "write", reservation.slot, reservation.incarnation)).toBe(false);
  expect(shared.holds(2, "read", reservation.slot, reservation.incarnation + 1)).toBe(false);
  shared.release(reservation);
  expect(holds()).toBe(false);
  // Revocation ends a hold the reservation still names.
  const other = shared.reserve(3, "read");
  expect(shared.holds(3, "read", other.slot, other.incarnation)).toBe(true);
  registry.revoke(3);
  expect(shared.holds(3, "read", other.slot, other.incarnation)).toBe(false);
});

test("the pipe directory stays bounded across 10,000 created and closed pipes", () => {
  const directory = new OwnerPipeDirectory();
  for (let index = 0; index < 10_000; index++) {
    const pipe = new PipeController({ relay: "manual" });
    const reader = pipe.retain(1, "read");
    directory.register(pipeSharedHandle(reader.handle()));
    reader.close();
    pipe.dispose();
  }
  // A sweep drops every closed entry once the directory doubled since the last one.
  expect(directory.size).toBeLessThan(64);
});

test("the pipe directory's sweep threshold follows a live peak down at the next sweep", () => {
  const directory = new OwnerPipeDirectory();
  const pipes: { close(): void }[] = [];
  const register = (open: boolean) => {
    const pipe = new PipeController({ relay: "manual" });
    const reader = pipe.retain(1, "read");
    directory.register(pipeSharedHandle(reader.handle()));
    pipes.push({ close: () => (reader.close(), pipe.dispose()) });
    if (!open) pipes.pop()!.close();
    return reader.handle().id;
  };
  // A peak of 100 live pipes: the sweep at 64 finds none closed, so the mark is 128.
  const live = Array.from({ length: 100 }, () => register(true));
  for (const id of live.slice(10)) directory.retire(id);
  expect(directory.size).toBe(10);
  // Closed pipes whose retire forwards are still in flight build up to the high-water mark.
  let peak = 0;
  for (let index = 0; index < 200; index++) {
    register(false);
    peak = Math.max(peak, directory.size);
  }
  expect(peak).toBe(127);
  // That sweep left the 10 live pipes and lowered the mark to 64.
  peak = 0;
  for (let index = 0; index < 200; index++) {
    register(false);
    peak = Math.max(peak, directory.size);
  }
  expect(peak).toBe(63);
  for (const pipe of pipes) pipe.close();
});

test("the first registration of a pipe id wins", () => {
  const directory = new OwnerPipeDirectory();
  const pipe = new PipeController({ relay: "manual" });
  const reader = pipe.retain(1, "read");
  cleanups.push(() => {
    reader.close();
    pipe.dispose();
  });
  const handle = pipeSharedHandle(reader.handle());
  directory.register(handle);
  const first = directory.lookup(handle.id);
  directory.register({ ...handle, buffer: new SharedArrayBuffer(handle.buffer.byteLength) });
  expect(directory.lookup(handle.id)).toBe(first);
  directory.retire(handle.id);
  expect(directory.lookup(handle.id)).toBeUndefined();
});
