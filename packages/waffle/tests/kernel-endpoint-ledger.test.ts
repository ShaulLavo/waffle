import { expect, test } from "bun:test";
import {
  KernelMappedPipes,
  kernelEndpointServer,
  MappedDirectories,
} from "../browser/process-broker/mapped-directories.js";
import { ServedAttachments } from "../browser/process-broker/served-attachments.js";
import { PipePublicationRegistry, type PipeSharedHandle } from "../proc/pipes.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";
import { KernelEndpointLedger } from "../vfs/worker/kernel-endpoint-ledger.js";
import type { KernelEndpointServer } from "../vfs/worker/host-client.js";

// What the page records of the kernel's maps and FIFO pipes, and the kernel's stop racing them.
const ROOT_PID = 3;
const ROOT_DIRECTORY = "root-directory";
const OPENER = 1;

/** The process broker's server over a real pipe broker, with one adopted root. */
function pageServer() {
  const directories = new MappedDirectories();
  const registry = new PipePublicationRegistry();
  const broker = new WorkerPipeBroker({ relay: "manual" });
  const errors: unknown[] = [];
  const server = kernelEndpointServer(
    new ServedAttachments(broker, { rootOf: () => ROOT_PID, noticesArrived: () => true }),
    new KernelMappedPipes(
      directories,
      (rootPid) => (rootPid === ROOT_PID ? ROOT_DIRECTORY : undefined),
      (rootPid) => (rootPid === ROOT_PID ? registry : undefined),
    ),
    broker,
    () => ROOT_PID,
    () => {},
    (error) => errors.push(error),
  );
  return { directories, broker, server, errors };
}

test("a FIFO pipe made just before the kernel stops is let go and disposed by the stop", async () => {
  const { directories, broker, server, errors } = pageServer();
  const ledger = new KernelEndpointLedger(server);
  const kernel = ledger.serving();
  const pipe = kernel.create(OPENER)!;
  expect(broker.sharedHandle(pipe.id)?.id).toBe(pipe.id);
  expect(ledger.size).toBe(1);
  let refunded: boolean | undefined;
  void directories.unmapped(ROOT_DIRECTORY).then((value) => {
    refunded = value;
  });
  ledger.stop();
  // The stop's unmap releases the kernel's pipe: the broker disposes it and the charge returns.
  expect(ledger.size).toBe(0);
  expect(broker.size).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(refunded).toBe(true);
  expect(errors).toEqual([]);
  broker.dispose();
});

test("a CREATE that arrives after the kernel stopped makes no pipe", () => {
  const { broker, server } = pageServer();
  const ledger = new KernelEndpointLedger(server);
  ledger.stop();
  expect(ledger.serving().create(OPENER)).toBeUndefined();
  expect(broker.size).toBe(0);
  expect(ledger.size).toBe(0);
  broker.dispose();
});

test("a map that the server answers after the kernel stopped gives the pipe straight back", async () => {
  let answer: (handle: PipeSharedHandle | undefined) => void = () => {};
  const unmapped: string[] = [];
  const handle = { id: "late" } as PipeSharedHandle;
  const server: KernelEndpointServer = {
    map: () => new Promise((resolve) => (answer = resolve)),
    create: () => undefined,
    unmap: (pipeId) => unmapped.push(pipeId),
    fault: () => {},
    cursor: () => Promise.resolve(undefined),
    cursorReleased: () => {},
    terminalReleased: () => {},
  };
  const ledger = new KernelEndpointLedger(server);
  const mapped = ledger.serving().map("late", OPENER);
  ledger.stop();
  answer(handle);
  expect(await mapped).toBeUndefined();
  expect(unmapped).toEqual(["late"]);
  expect(ledger.size).toBe(0);
});
