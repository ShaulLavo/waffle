import { expect, test } from "bun:test";
import {
  KernelMappedPipes,
  kernelEndpointServer,
  MappedDirectories,
} from "../browser/process-broker/mapped-directories.js";
import type { NoticeWaitsHost } from "../browser/process-broker/notice-waits.js";
import { ServedAttachments } from "../browser/process-broker/served-attachments.js";
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.ts";
import { PipeController, PipePublicationRegistry } from "../proc/pipes.js";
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

/** A root's pipe registry that counts its holder row's enrolments and collections. */
class CountingRegistry extends PipePublicationRegistry {
  readonly holderCalls: string[] = [];
  override registerProcess(pid: number): void {
    if (pid === KERNEL_FIFO_HOLDER_PID) this.holderCalls.push("register");
    super.registerProcess(pid);
  }
  override collectProcess(pid: number): void {
    if (pid === KERNEL_FIFO_HOLDER_PID) this.holderCalls.push("collect");
    super.collectProcess(pid);
  }
}

/**
 * The ledger with one adopted root, `ROOT_PID`, whose directory is `ROOT_DIRECTORY` and whose
 * pipe registry is `registry`, until `retire` drops the root as `ProcessBroker.retireRoots` does.
 */
function kernelLedger() {
  const directories = new MappedDirectories();
  const registry = new CountingRegistry();
  let adopted = true;
  const kernel = new KernelMappedPipes(
    directories,
    (rootPid) => (adopted && rootPid === ROOT_PID ? ROOT_DIRECTORY : undefined),
    (rootPid) => (adopted && rootPid === ROOT_PID ? registry : undefined),
  );
  const retire = () => {
    kernel.rootRetired(ROOT_PID);
    adopted = false;
  };
  return { directories, kernel, registry, retire };
}

/** The live process with fs context `context` belongs to `ROOT_PID`. */
const rootOfContext = (context: number) => (context === ROOT_PID ? ROOT_PID : undefined);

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
    pipes,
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
    const server = kernelEndpointServer(
      pipe.served,
      kernel,
      pipe.pipes,
      rootOfContext,
      noTerminals,
      (error) => errors.push(error),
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
      const server = kernelEndpointServer(
        pipe.served,
        kernel,
        pipe.pipes,
        rootOfContext,
        noTerminals,
        (error) => errors.push(error),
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

/** The page's server over a broker that makes kernel FIFO pipes for `ROOT_PID`. */
function fifoServer() {
  const ledger = kernelLedger();
  const pipes = new WorkerPipeBroker({ relay: "manual" });
  const errors: unknown[] = [];
  const server = kernelEndpointServer(
    new ServedAttachments(pipes, ARRIVED),
    ledger.kernel,
    pipes,
    rootOfContext,
    noTerminals,
    (error) => errors.push(error),
  );
  return { ...ledger, pipes, server, errors };
}

test("a FIFO pipe is made under the root's holder row and charged until the kernel lets it go", async () => {
  const { directories, registry, pipes, server, errors } = fifoServer();
  const first = server.create(ROOT_PID)!;
  expect(registry.enrolledPids()).toContain(KERNEL_FIFO_HOLDER_PID);
  expect(pipes.sharedHandle(first.id)?.id).toBe(first.id);
  const refund = await settledUnmap(directories, ROOT_DIRECTORY);
  expect(refund.unmapped()).toBeUndefined();
  // Let go before any end was admitted: the page disposes the pipe and refunds the charge.
  server.unmap(first.id);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(refund.unmapped()).toBe(true);
  expect(pipes.size).toBe(0);
  // The next FIFO pipe reuses the row: it is never enrolled again while the root is adopted.
  const second = server.create(ROOT_PID)!;
  server.unmap(second.id);
  expect(registry.holderCalls).toEqual(["register"]);
  expect(registry.isRevoked(KERNEL_FIFO_HOLDER_PID)).toBe(false);
  expect(errors).toEqual([]);
  pipes.dispose();
});

test("a FIFO pipe needs an adopted root", () => {
  const { registry, pipes, server, retire } = fifoServer();
  expect(server.create(ROOT_PID + 1)).toBeUndefined();
  retire();
  expect(server.create(ROOT_PID)).toBeUndefined();
  expect(registry.holderCalls).toEqual([]);
  expect(pipes.size).toBe(0);
});

test("a retired root's holder row is collected once, after its last FIFO pipe and before the refund", async () => {
  const { directories, registry, server, retire, pipes } = fifoServer();
  const pipe = server.create(ROOT_PID)!;
  retire();
  // A foreign opener still holds the pipe: the row stays, and so does the charge.
  expect(registry.holderCalls).toEqual(["register"]);
  expect(registry.isRevoked(KERNEL_FIFO_HOLDER_PID)).toBe(false);
  let collectedAtRefund: readonly string[] | undefined;
  void directories.unmapped(ROOT_DIRECTORY).then(() => {
    collectedAtRefund = Array.from(registry.holderCalls);
  });
  server.unmap(pipe.id);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(collectedAtRefund).toEqual(["register", "collect"]);
  server.unmap(pipe.id);
  expect(registry.holderCalls).toEqual(["register", "collect"]);
  pipes.dispose();
});

test("a root that retires with no FIFO pipe left collects its holder row at once", () => {
  const { registry, server, retire, pipes } = fifoServer();
  server.unmap(server.create(ROOT_PID)!.id);
  retire();
  expect(registry.holderCalls).toEqual(["register", "collect"]);
  expect(registry.enrolledPids()).not.toContain(KERNEL_FIFO_HOLDER_PID);
  pipes.dispose();
});

test("a pipe is served only to an installer of the root it was attached for", async () => {
  // The installer's process lives under `ROOT_PID`, and nothing is in flight.
  const host: NoticeWaitsHost = { rootOf: () => ROOT_PID, noticesArrived: () => true };
  for (const root of [ROOT_PID + 1, ROOT_PID, undefined]) {
    const { kernel } = kernelLedger();
    const pipe = attachedPipe(root, host);
    try {
      const server = kernelEndpointServer(
        pipe.served,
        kernel,
        pipe.pipes,
        rootOfContext,
        noTerminals,
        () => {},
      );
      const mapped = await server.map(pipe.id, INSTALLER);
      // Another root's pipe is unknown to this installer; a rootless one belongs to no root.
      expect(mapped?.id).toBe(root === ROOT_PID + 1 ? undefined : pipe.id);
      if (mapped) server.unmap(pipe.id);
    } finally {
      pipe.dispose();
    }
  }
});
