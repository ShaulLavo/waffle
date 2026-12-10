import { expect, test } from "bun:test";
import {
  KernelMappedPipes,
  kernelEndpointServer,
  MappedDirectories,
} from "../browser/process-broker/mapped-directories.js";
import type { NoticeWaitsHost } from "../browser/process-broker/notice-waits.js";
import { ServedAttachments } from "../browser/process-broker/served-attachments.js";
import { PipeController } from "../proc/pipes.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";

/** No root of the pipe tests here has a notice in flight, and no installer's root is known. */
const ARRIVED: NoticeWaitsHost = { rootOf: () => undefined, noticesArrived: () => true };
/** The fs context the pipe tests' kernel names as each pipe end's installer. */
const INSTALLER = 1;

/** These tests hold no terminal endpoints. */
const noTerminals = () => {};

test("a directory is unmapped once every image that mapped it stopped with proof", async () => {
  const directories = new MappedDirectories();
  const first = {};
  const second = {};
  directories.mapped("root", first);
  directories.mapped("root", second);
  let unmapped: boolean | undefined;
  void directories.unmapped("root").then((result) => {
    unmapped = result;
  });
  directories.stopped("root", first, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unmapped).toBeUndefined();
  directories.stopped("root", second, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unmapped).toBe(true);
  // A directory no image mapped has nothing to wait for.
  expect(await directories.unmapped("other")).toBe(true);
});

test("a stop that proves nothing leaves its directory possibly mapped", async () => {
  const directories = new MappedDirectories();
  const member = {};
  directories.mapped("root", member);
  directories.stopped("root", member, false);
  expect(await directories.unmapped("root")).toBe(false);
});

const ROOT_PID = 7;
const ROOT_DIRECTORY = "root";

/** The ledger with one adopted root, `ROOT_PID`, whose directory is `ROOT_DIRECTORY`. */
function kernelLedger() {
  const directories = new MappedDirectories();
  const kernel = new KernelMappedPipes(directories, (rootPid) =>
    rootPid === ROOT_PID ? ROOT_DIRECTORY : undefined,
  );
  return { directories, kernel };
}

/** Whether `directories` reports `directory` unmapped after the pending turns ran. */
async function settledUnmap(
  directories: MappedDirectories,
  directory: string,
): Promise<{ readonly unmapped: () => boolean | undefined }> {
  let unmapped: boolean | undefined;
  void directories.unmapped(directory).then((result) => {
    unmapped = result;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { unmapped: () => unmapped };
}

/** A pipe the page's broker attached, for root `root` when given. */
function attachedPipe(root?: number, host = ARRIVED) {
  const pipes = new WorkerPipeBroker({ relay: "manual" });
  const controller = new PipeController({ capacity: 8 });
  const reader = controller.retain(1, "read");
  pipes.attach(structuredClone(reader.handle()), root);
  const id = controller.sharedHandle().id;
  return {
    served: new ServedAttachments(pipes, host),
    id,
    dispose() {
      reader.close();
      controller.dispose();
      pipes.dispose();
    },
  };
}

test("a command root's refund waits for the kernel to unmap the root's pipes", async () => {
  const { directories, kernel } = kernelLedger();
  const image = {};
  directories.mapped(ROOT_DIRECTORY, image);
  // The kernel maps a pipe of the root, whose registry and wake word live in the root's buffers.
  kernel.mapped("pipe", ROOT_PID);
  kernel.mapped("pipe", ROOT_PID);
  directories.stopped(ROOT_DIRECTORY, image, true);
  const refund = await settledUnmap(directories, ROOT_DIRECTORY);
  expect(refund.unmapped()).toBeUndefined();
  kernel.unmapped("pipe");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(refund.unmapped()).toBe(true);
  // A second unmap of the same pipe changes nothing.
  kernel.unmapped("pipe");
  expect(await directories.unmapped(ROOT_DIRECTORY)).toBe(true);
});

test("the page's pipe-ring server charges a pipe the kernel maps to the pipe's root", async () => {
  const { directories, kernel } = kernelLedger();
  const pipe = attachedPipe(ROOT_PID);
  const errors: unknown[] = [];
  try {
    const server = kernelEndpointServer(pipe.served, kernel, noTerminals, (error) =>
      errors.push(error),
    );
    expect((await server.map(pipe.id, INSTALLER))?.id).toBe(pipe.id);
    const refund = await settledUnmap(directories, ROOT_DIRECTORY);
    expect(refund.unmapped()).toBeUndefined();
    server.unmap(pipe.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refund.unmapped()).toBe(true);
    // A pipe the page does not serve maps to nothing and charges nothing.
    expect(await server.map("unknown", INSTALLER)).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    pipe.dispose();
  }
});

test("a pipe the kernel maps with no adopted root is served and reported", async () => {
  for (const root of [undefined, ROOT_PID + 1]) {
    const { directories, kernel } = kernelLedger();
    const pipe = attachedPipe(root);
    const errors: unknown[] = [];
    try {
      const server = kernelEndpointServer(pipe.served, kernel, noTerminals, (error) =>
        errors.push(error),
      );
      // Served even so, or the ring reference the kernel maps it to release would leak.
      expect((await server.map(pipe.id, INSTALLER))?.id).toBe(pipe.id);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).name).toBe("UnchargedPipeMap");
      expect(await directories.unmapped(ROOT_DIRECTORY)).toBe(true);
    } finally {
      pipe.dispose();
    }
  }
});

test("a pipe is served only to an installer of the root it was attached for", async () => {
  // The installer's process lives under `ROOT_PID`, and nothing is in flight.
  const host: NoticeWaitsHost = { rootOf: () => ROOT_PID, noticesArrived: () => true };
  for (const root of [ROOT_PID + 1, ROOT_PID, undefined]) {
    const { kernel } = kernelLedger();
    const pipe = attachedPipe(root, host);
    try {
      const server = kernelEndpointServer(pipe.served, kernel, noTerminals, () => {});
      const mapped = await server.map(pipe.id, INSTALLER);
      // Another root's pipe is unknown to this installer; a rootless one belongs to no root.
      expect(mapped?.id).toBe(root === ROOT_PID + 1 ? undefined : pipe.id);
      if (mapped) server.unmap(pipe.id);
    } finally {
      pipe.dispose();
    }
  }
});
