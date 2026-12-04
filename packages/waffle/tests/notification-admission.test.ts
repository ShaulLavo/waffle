import { expect, spyOn, test } from "bun:test";
import { createNotificationBridge } from "../browser/notification-relay";
import { installSharedControlAllocator } from "../memory/allocator";
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
} from "../memory/reservations";

test("notification control-budget refusal closes both untransferred ports", () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(1),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const restoreAllocator = installSharedControlAllocator((length) =>
    reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  );
  const close = spyOn(MessagePort.prototype, "close");
  try {
    expect(() => createNotificationBridge("must-not-launch")).toThrow(SharedMemoryAdmissionError);
    expect(close).toHaveBeenCalledTimes(2);
    expect(new Set(close.mock.contexts).size).toBe(2);
    expect(reservations.snapshot().reservedBytes).toBe(0);
  } finally {
    close.mockRestore();
    restoreAllocator();
    reservations.dispose();
  }
});
