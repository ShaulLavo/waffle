import { expect, test } from "bun:test";
import { NetNamespace } from "../browser/net/helper.js";
import { loopbackFetchPairs } from "./loopback-fetch-fixture.js";

const pair = loopbackFetchPairs();

// Every Worker started in this file that is not yet terminated.
let live = 0;
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(...args: ConstructorParameters<typeof NativeWorker>) {
    super(...args);
    live++;
    const terminate = this.terminate.bind(this);
    let terminated = false;
    this.terminate = () => {
      if (!terminated) live--;
      terminated = true;
      terminate();
    };
  }
};

// Namespace creation waits for `release`, so it finishes only after the test that asked has ended.
const release = Promise.withResolvers<void>();
let created: Promise<NetNamespace> | undefined;
const create = NetNamespace.create.bind(NetNamespace);
NetNamespace.create = (...args) => (created = release.promise.then(() => create(...args)));

let setup: Promise<unknown> | undefined;

// The test ends, as a timed-out one does, while the pair's namespace is still being created.
test("a test that ends during a pair's setup", () => {
  setup = pair().catch((error: unknown) => error);
});

test("a pair set up for an ended test starts no Worker after that test's cleanup", async () => {
  release.resolve();
  await created;
  // The setup's continuation after the namespace resolves has run.
  await Bun.sleep(0);
  expect(live).toBe(0);
  expect(await setup).toBeInstanceOf(Error);
});
