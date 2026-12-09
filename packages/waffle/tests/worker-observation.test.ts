import { expect, test } from "bun:test";
import { UnprovenWorkers } from "../browser/process-broker/worker-observation.js";
import { collectGarbage } from "./collect-garbage.ts";

function sample(pid: number, bytes: bigint) {
  const memory = new BigInt64Array(1);
  memory[0] = bytes;
  return {
    memory,
    identity: { pid, parentPid: 1, rootPid: 1, job: pid, directory: `dir-${pid}` },
  };
}
const sizes = (unproven: UnprovenWorkers) => unproven.observe([]).map((row) => row.bytes);

test("two pending images at one PID stay visible until each proof settles", async () => {
  const unproven = new UnprovenWorkers();
  const source = Promise.withResolvers<void>();
  const successor = Promise.withResolvers<void>();
  unproven.retain(sample(7, 1n), source.promise);
  unproven.retain(sample(7, 2n), successor.promise);
  successor.resolve();
  await Bun.sleep(0);
  expect(sizes(unproven)).toEqual([1]);
  source.resolve();
  await Bun.sleep(0);
  expect(sizes(unproven)).toEqual([]);
});

test("a pending image is reported once while its sample is also live", () => {
  const unproven = new UnprovenWorkers();
  const worker = sample(7, 3n);
  unproven.retain(worker, new Promise(() => {}));
  expect(unproven.observe([worker]).map((row) => row.bytes)).toEqual([3]);
  expect(unproven.observe([]).map((row) => row.bytes)).toEqual([3]);
});

test("clear drops every pending image, and a late proof is harmless", async () => {
  const unproven = new UnprovenWorkers();
  const proof = Promise.withResolvers<void>();
  unproven.retain(sample(7, 1n), proof.promise);
  unproven.clear();
  expect(sizes(unproven)).toEqual([]);
  proof.resolve();
  await Bun.sleep(0);
  expect(sizes(unproven)).toEqual([]);
});

test("a pending image keeps only its sample and identity, never the stopped image", async () => {
  const unproven = new UnprovenWorkers();
  let image: object | undefined = {};
  const watch = new WeakRef(image);
  unproven.retain({ ...sample(7, 1n), image } as ReturnType<typeof sample>, new Promise(() => {}));
  image = undefined;
  expect(await collectGarbage(() => watch.deref() === undefined)).toBe(true);
  expect(sizes(unproven)).toEqual([1]);
});
