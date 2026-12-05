import { expect, test } from "bun:test";
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js";
import { takeDirectoryStampUnit } from "../proc/directory.js";
import type { OwnerLaunchPayload } from "../proc/owner/spawn.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import type { SpawnReceipt } from "../proc/worker-broker.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { spawnableFilesystem } from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

test("a fence never refuses a waiter whose child registered before its receipt settled", async () => {
  const template = createTestVfsIdentity();
  const filesystem = spawnableFilesystem({
    connect() {
      throw new Error("unused");
    },
    revoke: revokeVfsIdentity,
    reap: revokeVfsIdentity,
    async quiesce() {},
  });
  let open = true;
  const registered = new Set<number>();
  // The receipt's settlement trails registration, as the broker's admission chain does.
  const settling = Promise.withResolvers<void>();
  // Awaited instead of polled, so a registration that never happens reaches the test timeout.
  const registration = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const receipts = new SpawnReceipts({
    filesystem,
    template: () => template,
    open: () => open,
    async admit(transport, _request, receipt: SpawnReceipt) {
      await receipt.attached;
      receipt.registered();
      registered.add(transport.pid);
      registration.resolve();
      // A hook run by the child's launch closes admission before the admission returns.
      open = false;
      await settling.promise;
    },
    executableName: (_parent, executable) => executable,
    remembers: () => false,
    registered: (pid) => open && registered.has(pid),
    // The payload carries no resources and no attachment: nothing joins and nothing binds.
    join: () => Promise.resolve(undefined),
    bindPipe() {
      throw new Error("unused");
    },
    releasePipe() {},
    report: (error) => void errors.push(error),
  });
  const transport = createWorkerProcessTransport({ pid: 2 });
  const payload: OwnerLaunchPayload = {
    root: 1,
    transport,
    request: { executable: "fixture", argv: [], env: {}, cwd: "/", job: 0, fds: [] },
    vfsPid: 2,
    cloned: false,
    parentVfsPid: template.pid,
    parentCaller: template.caller,
    stamp: takeDirectoryStampUnit(transport.directory),
    attachment: false,
    sourceImage: 1,
    id: 1,
  };
  // The owner's reply reached the embedder before the payload reached the page.
  const admitted = receipts.admitted(transport.pid).then(
    () => "admitted",
    (error: unknown) => (error as Error).message,
  );
  receipts.receive(payload);
  await registration.promise;
  const fencing = receipts.fence();
  // A refusal would already have settled by the next task; a join is still waiting.
  await new Promise((resolve) => setTimeout(resolve));
  settling.resolve();
  await fencing;
  expect(await admitted).toBe("admitted");
  expect(errors).toEqual([]);
  revokeVfsIdentity(template);
});
