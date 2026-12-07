import { expect, test } from "bun:test";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import { OwnerRequestLane } from "../proc/owner/lane.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { InProcessOwnerWorker, pipeFreeOwnerHost } from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("stop drain test deadline");
    await Bun.sleep(1);
  }
}

/**
 * An owner host over the in-process owner, recording each image-settled the page receives.
 * The image is runtime-launched, or page-held when `launched` is false.
 */
function setup(launched = true) {
  const worker = new InProcessOwnerWorker();
  const settled: number[] = [];
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  });
  const toPage = Reflect.get(worker, "toPage") as (message: { type: string; key?: number }) => void;
  Reflect.set(worker, "toPage", (message: { type: string; key?: number }) => {
    if (message.type === "image-settled") settled.push(message.key!);
    toPage.call(worker, message);
  });
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
  const filesystem = createTestVfsIdentity();
  const image = host.registerImage(
    host.registerRoot(root, filesystem),
    root,
    filesystem,
    launched ? "guest" : "embedder",
  );
  const lanes = Reflect.get(host, "lanes") as Map<number, unknown>;
  /** Retire the image as a process stop does: image-settled reaches the page first. */
  async function retire() {
    host.retireImage(image.key);
    await until(() => settled.includes(image.key));
    // Let the owner's last deliveries reach the page.
    await Bun.sleep(5);
  }
  return { host, image, lanes, retire };
}

test("an image settled before its stop still drains the attachments it counted", async () => {
  const { host, image, retire } = setup();
  const lane = new OwnerRequestLane(
    { lane: image.channel.lane, body: image.channel.body },
    image.channel.doorbell,
  );
  lane.markAttached(lane.nextId);
  lane.announce();
  await retire();
  const drain = host.imageDrain(image.key, () => true);
  expect(drain.drain()).toBeInstanceOf(Promise);
  drain.terminated();
  host.dispose();
});

test("a settled image's join waits for its counted notice, then drops the lane view", async () => {
  const { host, image, lanes, retire } = setup();
  new OwnerRequestLane(
    { lane: image.channel.lane, body: image.channel.body },
    image.channel.doorbell,
  ).announce();
  await retire();
  host.imageStopped(image.key, true);
  expect(host.joins.has(image.key)).toBe(true);
  expect(lanes.has(image.key)).toBe(true);
  // The Worker is gone: the missing notice is abandoned, and the join releases with its lane.
  host.joins.terminated(image.key);
  await until(() => !host.joins.has(image.key));
  expect(lanes.has(image.key)).toBe(false);
  host.dispose();
});

test("a stop with nothing outstanding costs no wait", async () => {
  const { host, image, lanes, retire } = setup();
  await retire();
  expect(host.imageDrain(image.key, () => true).drain()).toBeUndefined();
  host.imageStopped(image.key, true);
  await until(() => !host.joins.has(image.key));
  expect(lanes.has(image.key)).toBe(false);
  host.dispose();
});

test("a page-held image's attachment that fails to post leaves no send record", () => {
  const { host, image } = setup(false);
  const sent: Map<number, { attachments: Map<number, unknown> }> = Reflect.get(host, "pageSent");
  const cell = new SharedArrayBuffer(4);
  // A function does not clone: the port refuses the message, so nothing was sent.
  const unclonable = { entries: [], data: { cell, call: () => {} } };
  expect(() =>
    image.channel.attachments.postMessage({ type: "attach", id: 1, attachment: unclonable }),
  ).toThrow();
  expect(sent.get(image.key)?.attachments.size).toBe(0);
  host.dispose();
});

test("a page-held image's unresolved send records go with its join", async () => {
  const { host, image, retire } = setup(false);
  const sent: Map<number, { attachments: Map<number, unknown> }> = Reflect.get(host, "pageSent");
  const port = image.channel.attachments;
  // A malformed id breaks the join, which then discards the next attachment unaliased.
  port.postMessage({ type: "attach", id: 0, attachment: { entries: [] } });
  const cell = new SharedArrayBuffer(4);
  port.postMessage({ type: "attach", id: 1, attachment: { entries: [], data: { cell } } });
  // A violated join still dispatches pipe notices: this one marks the port's progress.
  port.postMessage({ type: "pipe", handle: null });
  await until(() => Reflect.get(host.joins, "joins").get(image.key)?.dispatched === 1);
  expect(sent.get(image.key)?.attachments.size).toBe(1);
  await retire();
  host.imageStopped(image.key, true);
  await until(() => !host.joins.has(image.key));
  // The owner is alive; the image's records are gone with its join.
  expect(host.failed).toBeUndefined();
  expect(sent.has(image.key)).toBe(false);
  host.dispose();
});

test("releasing a violated join clears and disables a retained attachment sender's records", async () => {
  const { host, image, retire } = setup(false);
  const sent: Map<number, { attachments: Map<number, unknown>; pipes: Map<number, unknown> }> =
    Reflect.get(host, "pageSent");
  const port = image.channel.attachments;
  const post = port.postMessage;
  const record = sent.get(image.key)!;
  expect(record).toBeDefined();
  // Violate the join so the next attachment is discarded without being aliased.
  port.postMessage({ type: "attach", id: 0, attachment: { entries: [] } });
  port.postMessage({
    type: "attach",
    id: 1,
    attachment: { entries: [], data: { cell: new SharedArrayBuffer(4) } },
  });
  port.postMessage({ type: "pipe", handle: null });
  await until(() => Reflect.get(host.joins, "joins").get(image.key)?.dispatched === 1);
  expect(record.attachments.size).toBe(1);
  await retire();
  host.imageStopped(image.key, true);
  await until(() => !host.joins.has(image.key));
  // Even with the old port and post function retained, its send maps are empty and disabled.
  expect(record.attachments.size).toBe(0);
  expect(record.pipes.size).toBe(0);
  post.call(port, {
    type: "attach",
    id: 2,
    attachment: { entries: [], data: { cell: new SharedArrayBuffer(4) } },
  });
  post.call(port, {
    type: "pipe",
    handle: { id: "late", buffer: new SharedArrayBuffer(16) },
  });
  expect(record.attachments.size).toBe(0);
  expect(record.pipes.size).toBe(0);
  host.dispose();
});

test("replayed or withdrawn attachment ids fail immediately instead of parking", async () => {
  const { host, image } = setup(false);
  const port = image.channel.attachments;
  port.postMessage({ type: "attach", id: 1, attachment: { entries: [] } });
  const first = await host.joins.payload(image.key, 1, true);
  expect(first).toEqual({ entries: [] });
  await expect(host.joins.payload(image.key, 1, true)).rejects.toThrow(/attachment protocol/);
  host.dispose();

  const second = setup(false);
  second.image.channel.attachments.postMessage({ type: "withdrawn", id: 1 });
  await until(
    () => Reflect.get(second.host.joins, "joins").get(second.image.key)?.portThrough === 1,
  );
  await expect(second.host.joins.payload(second.image.key, 1, true)).rejects.toThrow(
    /attachment protocol/,
  );
  second.host.dispose();
});

test("duplicate attachment id while the first waiter is still pending rejects both without stranding", async () => {
  const { host, image } = setup(false);
  // Hold back the attachment on the port: the first receipt parks a pending waiter.
  const first = host.joins.payload(image.key, 1, true);
  const duplicate = host.joins.payload(image.key, 1, true);
  await expect(first).rejects.toThrow(/attachment protocol/);
  await expect(duplicate).rejects.toThrow(/attachment protocol/);
  expect(Reflect.get(host.joins, "joins").get(image.key)?.waiting.size).toBe(0);
  host.dispose();
});
