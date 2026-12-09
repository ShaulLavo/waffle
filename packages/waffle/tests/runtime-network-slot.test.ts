import { expect, test } from "bun:test";
import type { SharedFilesystem } from "../browser/shared-fs.js";
import type { RuntimeReservations } from "../memory/reservations.js";
import { createNetworkSlot } from "../runtime/network.js";

test("retiring a network that was never activated schedules no work", () => {
  let attempts = 0;
  const slot = createNetworkSlot({
    // Activation is the only reader of these; a never-activated slot must not touch them.
    filesystem: {} as SharedFilesystem,
    reservations: {} as RuntimeReservations,
    isDisposed: () => true,
    assertLive: () => {},
  });
  const retirement = slot.retire(async () => {
    attempts += 1;
  });
  expect(retirement).toBeUndefined();
  expect(attempts).toBe(0);
  expect(slot.current).toBeUndefined();
});
