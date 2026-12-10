import { expect, test } from "bun:test";
import {
  BrowserProcessBroker,
  createBrokerWith,
  type BrowserProcessBrokerOptions,
} from "../browser/process-broker.js";
import type { ProcessFilesystem } from "../browser/process-broker/contracts.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { inProcessOwner, spawnableFilesystem } from "./owner-page-helpers.js";

function brokerOptions(): BrowserProcessBrokerOptions {
  const identities = new ProcessIdentityAllocator();
  return {
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table: new ProcessTable(identities),
    registry: new ExecutableRegistry(),
    filesystem: spawnableFilesystem({
      connect() {
        throw new Error("unused");
      },
      revoke: revokeVfsIdentity,
      reap: revokeVfsIdentity,
      async quiesce() {},
    }) as ProcessFilesystem,
    launch() {
      throw new Error("no process starts in this test");
    },
  };
}

test("a broker built while a strategy runs, from the same options, gets none of its strategies", async () => {
  const options = brokerOptions();
  let wrapped = 0;
  let nested: BrowserProcessBroker | undefined;
  const outer = createBrokerWith(options, {
    collectProcess: (collect) => {
      wrapped++;
      if (wrapped === 1) nested = new BrowserProcessBroker(options);
      return collect;
    },
  });
  expect(wrapped).toBe(1);
  expect(nested).toBeInstanceOf(BrowserProcessBroker);
  await Promise.all([outer.dispose(), nested?.dispose()]);
});
