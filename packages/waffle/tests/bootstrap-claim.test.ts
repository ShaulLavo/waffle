import { expect, test } from "bun:test";
import {
  allocateBootstrapClaim,
  claimBootstrap,
  retireBootstrap,
} from "../browser/worker/bootstrap-claim.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { failFirstWorkerImport } from "./first-worker-import.js";

test("a Worker's bootstrap claim and the broker's retirement exclude each other", () => {
  const claimed = allocateBootstrapClaim();
  expect(claimBootstrap(claimed.buffer)).toBe(true);
  expect(retireBootstrap(claimed)).toBe(false);
  const retired = allocateBootstrapClaim();
  expect(retireBootstrap(retired)).toBe(true);
  expect(retireBootstrap(retired)).toBe(true);
  expect(claimBootstrap(retired.buffer)).toBe(false);
  expect(claimBootstrap(undefined)).toBe(true);
  expect(() => claimBootstrap(new SharedArrayBuffer(8))).toThrow(TypeError);
});

test("the real bootstrap of a retired Worker posts nothing and never runs its guest", async () => {
  const claim = allocateBootstrapClaim();
  retireBootstrap(claim);
  const posted: unknown[] = [];
  const request = { bootstrapClaim: claim.buffer } as unknown as RuntimeWorkerRequest;
  await failFirstWorkerImport(request, (message) => posted.push(message));
  expect(posted).toEqual([]);
});
