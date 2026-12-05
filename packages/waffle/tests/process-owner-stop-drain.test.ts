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

/** An owner host over the in-process owner, recording each image-settled the page receives. */
function setup() {
  const worker = new InProcessOwnerWorker();
  const settled: number[] = [];
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    allocate: (length) => new SharedArrayBuffer(length),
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
  const image = host.registerImage(host.registerRoot(root, filesystem), root, filesystem, true);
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
  const lane = new OwnerRequestLane(image.channel.lane);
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
  new OwnerRequestLane(image.channel.lane).announce();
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
