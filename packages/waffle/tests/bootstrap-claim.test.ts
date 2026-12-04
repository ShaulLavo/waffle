import { expect, test } from "bun:test";
import {
  claimBootstrap,
  clearPipeReservation,
  closePipeReservationAdmission,
  enterPipeReservation,
  initializeBootstrapClaim,
  pipeReservationOwner,
  retireBootstrap,
} from "../core/control/bootstrap-claim.ts";
import { reviveTaggedCells } from "../core/control/cells.ts";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { claimBootstrapCapabilities } from "../browser/process-broker/bootstrap-claims.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FilesystemSection } from "../core/filesystem-section.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { markStarted, outcomeWord, reviveOutcome, serializeOutcome } from "../proc/outcome.js";
import {
  PipeController,
  PipePublicationRegistry,
  attachPipeController,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
} from "../proc/pipes.js";
import { allocatePtyGeometry, attachPtyEndpoint } from "../proc/pty.js";
import {
  createWorkerProcessTransport,
  installWorkerBindings,
  workerProcessPipeRegistry,
  workerProcessState,
  WorkerProcessClient,
} from "../proc/worker-client.js";
import { WorkerPipeBroker, createWorkerPipeCodec } from "../proc/worker-pipes.js";
import { VfsRuntimeClient, createSiblingVfsIdentity } from "../vfs/runtime-bridge.js";
import { failFirstWorkerImport } from "./first-worker-import.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

const allocateBootstrapClaim = () => new Int32Array(new SharedArrayBuffer(4));
function claimed(claim: Int32Array<SharedArrayBuffer>) {
  return { bootstrapClaim: claim.buffer };
}

test("a Worker's bootstrap claim and the broker's retirement exclude each other", () => {
  const won = allocateBootstrapClaim();
  expect(claimBootstrap(claimed(won))).toBe(true);
  expect(retireBootstrap(won)).toBe(false);
  expect(claimBootstrap(claimed(won))).toBe(true);
  const retired = allocateBootstrapClaim();
  expect(retireBootstrap(retired)).toBe(true);
  expect(retireBootstrap(retired)).toBe(true);
  expect(claimBootstrap(claimed(retired))).toBe(false);
  expect(claimBootstrap(undefined)).toBe(true);
  expect(claimBootstrap({})).toBe(true);
  expect(() => claimBootstrap({ bootstrapClaim: new SharedArrayBuffer(8) })).toThrow(TypeError);
});

test("a late Worker release preserves the owner tag after the broker clears the reservation", () => {
  const claim = allocateBootstrapClaim();
  initializeBootstrapClaim(claim);
  const owner = pipeReservationOwner(claim);
  expect(claimBootstrap(claimed(claim))).toBe(true);
  enterPipeReservation(claim);
  expect(closePipeReservationAdmission(claim)).toBeDefined();
  expect(clearPipeReservation(claim)).toBe(true);
  const stopped = Atomics.load(claim, 0);
  expect(clearPipeReservation(claim)).toBe(false);
  expect(pipeReservationOwner(claim)).toBe(owner);
  expect(Atomics.load(claim, 0)).toBe(stopped);
});

const unusedCodec = (): never => {
  throw new Error("unused descriptor codec");
};

// Every decoder of a bootstrap capability claims first, so custom workers claim without
// calling anything extra, and a retired image yields no authority at all.
test("each bootstrap capability claims its image, and refuses once the image is retired", () => {
  const root = createWorkerProcessTransport({ capacity: 4 });
  root.data = { pipeRegistry: { buffer: new SharedArrayBuffer(8) } };
  const connection = { ...createTestVfsIdentity(), port: new MessageChannel().port1 };
  const outcome = serializeOutcome(outcomeWord());
  const registry = new PipePublicationRegistry({ processCapacity: 8, cellsPerProcess: 8 }).handle();
  const pipes = [new PipeController({ capacity: 8 }), new PipeController({ capacity: 8 })];
  const pid = 5;
  // Each attach takes a fresh reference, so every use gets its own retained endpoint.
  const endpoint = (index = 0, mode: "read" | "write" = "read") =>
    pipes[index]!.retain(pid, mode).handle();
  const pty = () => ({
    role: "slave" as const,
    read: endpoint(0, "read"),
    write: endpoint(1, "write"),
    geometry: allocatePtyGeometry(80, 24),
  });
  const codec = createWorkerPipeCodec();
  const uses: [string, (claim: { bootstrapClaim: SharedArrayBuffer }) => unknown][] = [
    ["process state", (claim) => workerProcessState({ ...root, ...claim })],
    [
      "process client",
      (claim) =>
        new WorkerProcessClient({
          transport: { ...root, ...claim },
          descriptors: new DescriptorTable(),
          codec: { import: unusedCodec, export: unusedCodec, discard: unusedCodec },
          postMessage() {},
        }),
    ],
    ["pipe registry", (claim) => workerProcessPipeRegistry({ ...root, ...claim })],
    [
      "inherited bindings",
      (claim) =>
        installWorkerBindings({ ...root, ...claim }, new DescriptorTable(), {
          import: () => undefined,
        } as never),
    ],
    ["pipe registry attach", (claim) => attachPipePublicationRegistry({ ...registry, ...claim })],
    ["pipe endpoint", (claim) => attachPipeEndpoint({ ...endpoint(), ...claim })],
    ["pipe controller", (claim) => attachPipeController({ ...endpoint(), ...claim })],
    ["pty endpoint", (claim) => attachPtyEndpoint({ ...pty(), ...claim })],
    [
      "inherited pipe token",
      (claim) => codec.import({ kind: "pipe", endpoint: { ...endpoint(), ...claim } }, pid),
    ],
    ["inherited pty token", (claim) => codec.import({ kind: "pty", ...pty(), ...claim }, pid)],
    ["filesystem client", (claim) => new VfsRuntimeClient({ ...connection, ...claim })],
    [
      "sibling filesystem section",
      (claim) => new FilesystemSection(createSiblingVfsIdentity({ ...connection, ...claim })),
    ],
    ["filesystem section", (claim) => new FilesystemSection({ ...connection, ...claim })],
    ["entry commit", (claim) => markStarted(reviveOutcome({ ...outcome, ...claim }))],
  ];
  for (const [name, use] of uses) {
    const won = allocateBootstrapClaim();
    try {
      use(claimed(won));
    } catch {
      // Only the claim matters here; a later validation failure still claimed first.
    }
    expect(retireBootstrap(won), name).toBe(false);
    const retired = allocateBootstrapClaim();
    retireBootstrap(retired);
    expect(() => use(claimed(retired)), name).toThrow("retired before it started");
  }
  connection.port.close();
  for (const pipe of pipes) pipe.dispose();
});

test("the real bootstrap of a retired Worker posts nothing and never runs its guest", async () => {
  const claim = allocateBootstrapClaim();
  retireBootstrap(claim);
  const posted: unknown[] = [];
  const request = { runtimeProcess: claimed(claim) } as unknown as RuntimeWorkerRequest;
  await failFirstWorkerImport(request, (message) => posted.push(message));
  expect(posted).toEqual([]);
});

test.each(["diagnostic", "machine-id", "filesystem"] as const)(
  "the %s decoder refuses its record from the broker's retired bootstrap",
  (kind) => {
    const claim = allocateBootstrapClaim();
    const filesystem = createTestVfsIdentity();
    const transport = createWorkerProcessTransport();
    transport.resources.push({
      kind: "machine-id-file",
      machineId: "1".repeat(32),
      offset: new SharedArrayBuffer(8),
      fdflags: 0,
    });
    const outcome = serializeOutcome(workerProcessState(transport).signals.outcome);
    const bootstrap = claimBootstrapCapabilities(claim.buffer, {
      filesystem,
      runtimeProcess: transport,
      outcome,
    });
    const diagnostic = bootstrap.outcome.type === "outcome-cell" && bootstrap.outcome.diagnostic;
    if (!diagnostic) throw new Error("expected a tagged diagnostic");
    expect(retireBootstrap(claim)).toBe(true);
    const terminal = createRuntimeTerminalCodec({
      fallback: { import: unusedCodec, export: unusedCodec, discard: unusedCodec },
    });
    const fs = createFilesystemDescriptorCodec(bootstrap.filesystem);
    const rejectRetired = "retired before it started";
    const use = {
      diagnostic: () => reviveTaggedCells(diagnostic),
      "machine-id": () => terminal.import(bootstrap.runtimeProcess.resources[0], 1),
      filesystem: () => fs.import({ kind: "filesystem", resource: "directory", kernelFd: 4 }, 1),
    };
    expect(use[kind]).toThrow(rejectRetired);
  },
);

// A retired image's pipe handle must not reach the relay owner's callback, nor be answered by
// a controller another process already attached for the same pipe.
test("a retired image's pipe handles reach neither the import callback nor a cached controller", () => {
  const pipe = new PipeController({ capacity: 8 });
  const other = new PipeController({ capacity: 8 });
  const pid = 5;
  const retired = allocateBootstrapClaim();
  retireBootstrap(retired);
  const seen: string[] = [];
  const codec = createWorkerPipeCodec({ onPipe: (handle) => seen.push(handle.id) });
  const endpoint = pipe.retain(pid, "read").handle();
  expect(() =>
    codec.import({ kind: "pipe", endpoint: { ...endpoint, ...claimed(retired) } }, pid),
  ).toThrow("retired before it started");
  const pty = {
    kind: "pty" as const,
    role: "slave" as const,
    read: pipe.retain(pid, "read").handle(),
    write: other.retain(pid, "write").handle(),
    geometry: allocatePtyGeometry(80, 24),
  };
  expect(() => codec.import({ ...pty, ...claimed(retired) }, pid)).toThrow(
    "retired before it started",
  );
  expect(() => codec.import({ ...pty, read: { ...pty.read, ...claimed(retired) } }, pid)).toThrow(
    "retired before it started",
  );
  expect(() => codec.import({ ...pty, write: { ...pty.write, ...claimed(retired) } }, pid)).toThrow(
    "retired before it started",
  );
  expect(seen).toEqual([]);
  const broker = new WorkerPipeBroker({ relay: "manual" });
  const cached = broker.attach(pipe.retain(pid, "write").handle());
  const won = allocateBootstrapClaim();
  expect(broker.attach({ ...pipe.retain(pid, "write").handle(), ...claimed(won) })).toBe(cached);
  expect(retireBootstrap(won)).toBe(false);
  expect(() =>
    broker.attach({ ...pipe.retain(pid, "write").handle(), ...claimed(retired) }),
  ).toThrow("retired before it started");
  broker.dispose();
  pipe.dispose();
  other.dispose();
});
