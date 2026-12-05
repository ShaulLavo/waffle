import { expect, test } from "bun:test";
import { LogicalAppend } from "../browser/gpu/transport.ts";
import type { SliceBudget } from "../browser/gpu/scheduler.ts";
import {
  command,
  handle,
  joinRecords,
  openDevice,
  RecordingTarget,
  rig,
} from "./fixtures/gpu/core-fixture.ts";
import { publishReplayed } from "./fixtures/gpu/publish.ts";

// A one-byte budget ends every slice after one step, as the 4 ms clock does on a loaded runner.
const oneStep: SliceBudget = { bytes: 1, milliseconds: 1, now: () => 0 };
const encoders = () =>
  joinRecords(
    ...[10, 11, 12].map((id) =>
      command("device.create_command_encoder", {
        result: handle(id),
        receiver: handle(3),
        descriptor: null,
      }),
    ),
  );
const created = (target: RecordingTarget) =>
  target.calls.filter((call) => call.member === "createCommandEncoder").length;

test("an appended publication can outlive the slice that follows it", async () => {
  const target = new RecordingTarget();
  const { connection } = rig(target, 4096);
  await openDevice(connection);
  const append = new LogicalAppend(connection.commands, encoders());
  expect(append.advance()).toBe("done");
  expect(connection.slice(oneStep).kind).toBe("yield");
  expect(created(target)).toBeLessThan(3);
  connection.close();
});

test("fixture publication returns only after every record replayed", async () => {
  const target = new RecordingTarget();
  const { connection } = rig(target, 4096);
  await openDevice(connection);
  expect(publishReplayed(connection, encoders(), oneStep)).toBe("replayed");
  expect(created(target)).toBe(3);
  connection.close();
  expect(publishReplayed(connection, encoders(), oneStep)).toBe("terminal");
  expect(created(target)).toBe(3);
});
