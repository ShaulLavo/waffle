import { expect, test } from "bun:test";
import { LogicalAppend } from "../browser/gpu/transport.ts";
import type { GpuConnection, SliceBudget } from "../browser/gpu/scheduler.ts";
import type { SurfaceTarget } from "../browser/gpu/replay.ts";
import {
  command,
  handle,
  joinRecords,
  openDevice,
  RecordingTarget,
  rig,
  ROOT,
} from "./fixtures/gpu/core-fixture.ts";
import { publicationBound, publishReplayed } from "./fixtures/gpu/publish.ts";

// A one-byte budget ends every slice after one step, as the 4 ms clock does on a loaded runner.
const oneStep: SliceBudget = { bytes: 1, milliseconds: 1, now: () => 0 };
const budget = { budget: oneStep };
const encoder = (id: number) =>
  command("device.create_command_encoder", {
    result: handle(id),
    receiver: handle(3),
    descriptor: null,
  });
const encoders = () => joinRecords(encoder(10), encoder(11), encoder(12));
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
  expect(publishReplayed(connection, encoders(), budget)).toBe("replayed");
  expect(created(target)).toBe(3);
  connection.close();
  expect(publishReplayed(connection, encoders(), budget)).toBe("terminal");
  expect(created(target)).toBe(3);
});

interface SurfaceRig {
  readonly target: RecordingTarget;
  readonly connection: GpuConnection;
}
/** A device with configured surface 4, whose acquire and present the test controls. */
async function surfaceRig(
  acquire: () => boolean,
  present: (connection: GpuConnection) => void = () => {},
): Promise<SurfaceRig> {
  const target = new RecordingTarget();
  const surface = { id: 7 };
  // The present callback needs the connection that the rig below creates.
  const owner: { connection?: GpuConnection } = {};
  const surfaces: SurfaceTarget = {
    create: () => surface,
    configure() {},
    acquire: () =>
      acquire() ? { kind: "ready", texture: target.texture, status: 1 } : { kind: "await" },
    present() {
      if (owner.connection) present(owner.connection);
      return { kind: "ready", status: 1 };
    },
    unconfigure() {},
    release() {},
  };
  const { connection } = rig({ root: target.root, surfaces }, 4096);
  owner.connection = connection;
  await openDevice(connection);
  const setup = joinRecords(
    command("instance.create_surface", {
      result: handle(4),
      receiver: ROOT,
      descriptor: { next_in_chain: [{ sType: 4096, value: { surface_id: 7 } }], label: "" },
    }),
    command("surface.configure", {
      receiver: handle(4),
      config: {
        next_in_chain: [],
        device: handle(3),
        format: 22,
        usage: 16n,
        width: 64,
        height: 64,
        view_formats: [],
        alpha_mode: 0,
        present_mode: 1,
      },
    }),
  );
  expect(publishReplayed(connection, setup)).toBe("replayed");
  return { target, connection };
}
const acquireTexture = () =>
  command("surface.get_current_texture", { result: handle(8), token: 3, receiver: handle(4) });

test("a present ends a slice, not the publication, and later appends still replay", async () => {
  let appended = false;
  const { target, connection } = await surfaceRig(
    () => true,
    (owner) => {
      if (appended) return;
      appended = true;
      expect(new LogicalAppend(owner.commands, encoder(11)).advance()).toBe("done");
    },
  );
  try {
    expect(publishReplayed(connection, acquireTexture(), budget)).toBe("replayed");
    const batch = joinRecords(
      command("surface.present", { token: 4, receiver: handle(4) }),
      encoder(10),
    );
    expect(publishReplayed(connection, batch, budget)).toBe("replayed");
    expect(appended).toBe(true);
    expect(created(target)).toBe(2);
  } finally {
    connection.close();
  }
});

test("a suspended acquire is waited out before the records after it count", async () => {
  let polls = 0;
  const { target, connection } = await surfaceRig(() => ++polls > 3);
  try {
    const batch = joinRecords(acquireTexture(), encoder(10));
    expect(publishReplayed(connection, batch, budget)).toBe("replayed");
    expect(polls).toBeGreaterThan(3);
    expect(connection.replay.busy).toBe(false);
    expect(created(target)).toBe(1);
  } finally {
    connection.close();
  }
});

test("an acquire that never resumes fails clearly unless the caller stops there", async () => {
  const { target, connection } = await surfaceRig(() => false);
  try {
    const batch = joinRecords(acquireTexture(), encoder(10));
    expect(publishReplayed(connection, batch, { stopAtSuspension: true })).toBe("suspended");
    expect(connection.replay.busy).toBe(true);
    expect(() => publishReplayed(connection, encoder(11))).toThrow(
      "GPU fixture publication stayed suspended past its bound",
    );
    expect(created(target)).toBe(0);
  } finally {
    connection.close();
  }
});

test("a final slice that expires before any work still reports the suspension", async () => {
  const { connection } = await surfaceRig(() => false);
  // With a one-byte budget each slice reads the clock twice: at its start and before its one
  // step. Only the last slice's second read has expired, so that slice does no work.
  let reads = 0;
  const finalSliceExpires: SliceBudget = {
    bytes: 1,
    milliseconds: 1,
    now: () => {
      const read = reads++;
      return read === publicationBound * 2 - 1 ? 1 : 0;
    },
  };
  try {
    const batch = joinRecords(acquireTexture(), encoder(10));
    expect(publishReplayed(connection, batch, { stopAtSuspension: true })).toBe("suspended");
    expect(() => publishReplayed(connection, encoder(11), { budget: finalSliceExpires })).toThrow(
      "GPU fixture publication stayed suspended past its bound",
    );
    expect(reads).toBe(publicationBound * 2);
  } finally {
    connection.close();
  }
});
