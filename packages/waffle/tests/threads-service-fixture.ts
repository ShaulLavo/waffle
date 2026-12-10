import { Wasi } from "../core/wasi.ts";
import { RIGHTS_ALL } from "../core/rights.ts";
import { ThreadService } from "../thread/service.ts";
import { PipeController } from "../proc/pipes.ts";
import {
  VfsRuntimeClient,
  createSiblingVfsIdentity,
  type VfsConnection,
} from "../vfs/runtime-bridge.ts";
import { createTestIdentity } from "./fixtures/vfs-test-identity.ts";
import type { HostCommand, HostEvent } from "./threads-service-host.ts";
import { readOutcome, type OutcomeWord } from "../proc/outcome.ts";
import { createThreadLaneOwner } from "../thread/lane.ts";
import type { ThreadKey } from "../thread/protocol.ts";

/**
 * A thread service over a real kernel lane whose host can hold reads (`cold`) or a write. With
 * `threadLane`, thread 1 has its own sibling lane, as the service Worker gives each thread.
 */
export async function serviceFixture(
  mode: "cold" | "growth" = "cold",
  memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true }),
  options: { readonly threadLane?: boolean } = {},
) {
  const identity = createTestIdentity();
  const lane = new MessageChannel();
  const sibling = options.threadLane ? createSiblingVfsIdentity(identity) : undefined;
  const siblingLane = sibling ? new MessageChannel() : undefined;
  const connection: VfsConnection = { ...identity, port: lane.port2 };
  const worker = new Worker(new URL("./threads-service-host.ts", import.meta.url).href);
  const events: HostEvent[] = [];
  const waits = new Map<HostEvent["kind"], ReturnType<typeof Promise.withResolvers<void>>>();
  const send = (command: HostCommand, transfer: Transferable[] = []) =>
    worker.postMessage(command, transfer);
  const event = (kind: HostEvent["kind"]) => {
    if (events.some((event) => event.kind === kind)) return Promise.resolve();
    const wait = Promise.withResolvers<void>();
    waits.set(kind, wait);
    return wait.promise;
  };
  worker.onmessage = ({ data }: MessageEvent<HostEvent>) => {
    events.push(data);
    if (data.kind === "error")
      for (const wait of waits.values()) wait.reject(new Error(data.message));
    waits.get(data.kind)?.resolve();
  };
  worker.onerror = (error) => {
    for (const wait of waits.values()) wait.reject(new Error(error.message));
  };
  // The kernel serves the lane before the Wasi binds its stdio to kernel slots.
  send(
    {
      kind: "start",
      mode,
      laneId: identity.laneId,
      context: identity.contextKey,
      sab: identity.sab,
      slotTable: identity.slotTable,
      port: lane.port1,
      ...(sibling && siblingLane
        ? { sibling: { laneId: sibling.laneId, sab: sibling.sab, port: siblingLane.port1 } }
        : {}),
    },
    siblingLane ? [lane.port1, siblingLane.port1] : [lane.port1],
  );
  try {
    await event("ready");
  } catch (error) {
    worker.terminate();
    lane.port2.close();
    siblingLane?.port2.close();
    throw error;
  }
  const pipe = new PipeController({ relay: "manual" });
  const reader = pipe.retain(2, "read");
  const client = new VfsRuntimeClient(connection);
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: client,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const descriptors = wasi.descriptors;
  let service: ThreadService | undefined;
  const dispose = async () => {
    send({ kind: "release" });
    const errors: unknown[] = [];
    try {
      service?.cancelAll();
      await service?.drain();
    } catch (error) {
      errors.push(error);
    }
    try {
      descriptors.dispose();
      client.dispose();
      send({ kind: "stop" });
      await event("stopped");
    } catch (error) {
      errors.push(error);
    } finally {
      reader.close();
      pipe.dispose();
      worker.terminate();
      lane.port1.close();
      lane.port2.close();
      siblingLane?.port2.close();
    }
    if (errors.length) throw new AggregateError(errors, "thread fixture teardown failed");
  };
  try {
    const root = client.preopen("/");
    const resolved = client.resolve(root, "file");
    if (typeof resolved === "number" || resolved.node === undefined)
      throw new Error(`thread fixture file is missing: ${String(resolved)}`);
    const handle = resolved.node;
    client.retain(handle);
    const resource = { kind: "file" as const, handle, append: false };
    const fd = descriptors.open(resource, RIGHTS_ALL, RIGHTS_ALL, () => client.release(handle));
    const writer = pipe.retain(1, "write");
    const writerFd = descriptors.open(writer, RIGHTS_ALL, RIGHTS_ALL);
    service = new ThreadService({
      directory: "test",
      pid: 1,
      memory,
      filesystem: client,
      descriptors,
    });
    if (sibling && siblingLane)
      service.attachThreadLane(1, { ...sibling, port: siblingLane.port2 });
    let sequence = 0;
    const call = (tid = 1) => ({
      thread: { directory: "test", pid: 1, tid },
      sequence: ++sequence,
    });
    return {
      client,
      wasi,
      descriptors,
      resource,
      fd,
      memory,
      service,
      call,
      dispose,
      event,
      send,
      events,
      writerFd,
      writer,
      reader,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * A thread lane owner whose requests reach `fixture`'s thread service. A lane failure is recorded
 * in `failures` and rejects `idle`.
 */
export function fixtureLaneOwner(
  fixture: Awaited<ReturnType<typeof serviceFixture>>,
  options: {
    readonly thread: ThreadKey;
    readonly port: MessagePort;
    readonly reply: SharedArrayBuffer;
    readonly outcome: OutcomeWord;
    readonly idle: { reject(reason: unknown): void };
    readonly failures: unknown[];
  },
) {
  return createThreadLaneOwner({
    thread: options.thread,
    lane: { port: options.port, reply: options.reply },
    terminal: () => readOutcome(options.outcome) !== null,
    failed: (error) => {
      options.failures.push(error);
      options.idle.reject(error);
    },
    dispatcher: {
      dispatch(key, request) {
        if (request.kind === "spawn") throw new Error("unexpected spawn");
        return fixture.service.submit(key, request);
      },
    },
  });
}
