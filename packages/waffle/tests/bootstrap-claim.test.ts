import { expect, test } from "bun:test";
import { claimBootstrap, retireBootstrap } from "../core/control/bootstrap-claim.ts";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FilesystemSection } from "../core/filesystem-section.js";
import { markStarted, outcomeWord, reviveOutcome, serializeOutcome } from "../proc/outcome.js";
import {
  createWorkerProcessTransport,
  installWorkerBindings,
  workerProcessPipeRegistry,
  workerProcessState,
  WorkerProcessClient,
} from "../proc/worker-client.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { failFirstWorkerImport } from "./first-worker-import.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

const allocateBootstrapClaim = () => new Int32Array(new SharedArrayBuffer(4));
function claimed(claim: Int32Array<SharedArrayBuffer>) {
  return { bootstrapClaim: claim.buffer };
}

test("a Worker's bootstrap claim and the broker's retirement exclude each other", () => {
  const won = allocateBootstrapClaim();
  expect(claimBootstrap(claimed(won))).toBe(true);
  expect(retireBootstrap(won)).toBe(false);
  expect(claimBootstrap(claimed(won))).toBe(true);
  const retired = allocateBootstrapClaim();
  expect(retireBootstrap(retired)).toBe(true);
  expect(retireBootstrap(retired)).toBe(true);
  expect(claimBootstrap(claimed(retired))).toBe(false);
  expect(claimBootstrap(undefined)).toBe(true);
  expect(claimBootstrap({})).toBe(true);
  expect(() => claimBootstrap({ bootstrapClaim: new SharedArrayBuffer(8) })).toThrow(TypeError);
});

const unusedCodec = (): never => {
  throw new Error("unused descriptor codec");
};

// Every decoder of a bootstrap capability claims first, so custom workers claim without
// calling anything extra, and a retired image yields no authority at all.
test("each bootstrap capability claims its image, and refuses once the image is retired", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: { buffer: new SharedArrayBuffer(8) } };
  const connection = { ...createTestVfsIdentity(), port: new MessageChannel().port1 };
  const outcome = serializeOutcome(outcomeWord());
  const uses: [string, (claim: { bootstrapClaim: SharedArrayBuffer }) => unknown][] = [
    ["process state", (claim) => workerProcessState({ ...root, ...claim })],
    [
      "process client",
      (claim) =>
        new WorkerProcessClient({
          transport: { ...root, ...claim },
          descriptors: new DescriptorTable(),
          codec: { import: unusedCodec, export: unusedCodec, discard: unusedCodec },
          postMessage() {},
        }),
    ],
    ["pipe registry", (claim) => workerProcessPipeRegistry({ ...root, ...claim })],
    [
      "inherited bindings",
      (claim) =>
        installWorkerBindings({ ...root, ...claim }, new DescriptorTable(), {
          import: () => undefined,
        } as never),
    ],
    ["filesystem client", (claim) => new VfsRuntimeClient({ ...connection, ...claim })],
    ["filesystem section", (claim) => new FilesystemSection({ ...connection, ...claim })],
    ["entry commit", (claim) => markStarted(reviveOutcome({ ...outcome, ...claim }))],
  ];
  for (const [name, use] of uses) {
    const won = allocateBootstrapClaim();
    try {
      use(claimed(won));
    } catch {
      // Only the claim matters here; a later validation failure still claimed first.
    }
    expect(retireBootstrap(won), name).toBe(false);
    const retired = allocateBootstrapClaim();
    retireBootstrap(retired);
    expect(() => use(claimed(retired)), name).toThrow("retired before it started");
  }
  connection.port.close();
});

test("the real bootstrap of a retired Worker posts nothing and never runs its guest", async () => {
  const claim = allocateBootstrapClaim();
  retireBootstrap(claim);
  const posted: unknown[] = [];
  const request = { runtimeProcess: claimed(claim) } as unknown as RuntimeWorkerRequest;
  await failFirstWorkerImport(request, (message) => posted.push(message));
  expect(posted).toEqual([]);
});
