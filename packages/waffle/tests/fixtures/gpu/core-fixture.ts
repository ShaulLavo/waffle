import { gpuPayloadLayout } from "../../../browser/display/generated/graphics-layout.js";
import type { GraphicsOpen } from "../../../browser/display/protocol.js";
import { serviceAccess } from "./service-access.js";
import { expect } from "bun:test";
import { gpuStream } from "../../../browser/gpu/generated/tables.ts";
import { encodeGpuCommand } from "../../../tooling/gpu-stream-layout.ts";
import { RecordRing } from "../../../browser/gpu/ring.ts";
import { GpuConnection } from "../../../browser/gpu/scheduler.ts";
import { ServiceCredit } from "../../../browser/gpu/protocol.ts";
import { publishReplayed, type Publication, type PublishOptions } from "./publish.ts";
import type { ReplayTarget } from "../../../browser/gpu/replay.ts";

export function graphicsOpen(id = 1): GraphicsOpen {
  return {
    type: "open",
    id,
    control: new SharedArrayBuffer(64),
    commands: new SharedArrayBuffer(4160),
    replies: new SharedArrayBuffer(4160),
    arena: new SharedArrayBuffer(gpuPayloadLayout.byteLength),
  };
}
export function handle(id: number, generation = 1) {
  return { id, generation };
}
export const ROOT = handle(1);
export function command(name: string, value: unknown): Uint8Array {
  return encodeGpuCommand(gpuStream, name, value);
}
export function ring(capacity: number, header: 8 | 16 = 8): RecordRing {
  return new RecordRing(new SharedArrayBuffer(64 + capacity), header);
}
export function joinRecords(...records: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(records.reduce((sum, record) => sum + record.byteLength, 0));
  let at = 0;
  for (const record of records) {
    output.set(record, at);
    at += record.byteLength;
  }
  return output;
}
export function words(opcode: number, values: readonly number[], flags = 0): Uint8Array {
  const bytes = new Uint8Array(Math.ceil((8 + values.length * 4) / 8) * 8);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, opcode, true);
  view.setUint16(2, flags, true);
  view.setUint32(4, bytes.byteLength, true);
  values.forEach((value, index) => view.setUint32(8 + index * 4, value, true));
  return bytes;
}
export function encodeBlob(encoder: number, commands: Uint8Array): Uint8Array {
  const output = new Uint8Array(Math.ceil((20 + commands.byteLength) / 8) * 8);
  output.set(words(0x1001, [encoder, 1, commands.byteLength]));
  new DataView(output.buffer).setUint32(4, output.byteLength, true);
  output.set(commands, 20);
  return output;
}
export function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("Uninitialized deferred");
  };
  let reject: (reason: unknown) => void = () => {
    throw new Error("Uninitialized deferred");
  };
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
export function rig(target: ReplayTarget, capacity = 256, replyCapacity = 4096) {
  const commands = ring(capacity);
  const replies = ring(replyCapacity, 16);
  const credit = new ServiceCredit();
  const connection = new GpuConnection(commands, replies, target, credit, {
    access: serviceAccess(),
  });
  return { commands, replies, credit, connection };
}
export function send(
  connection: GpuConnection,
  bytes: Uint8Array,
  options?: PublishOptions,
): Publication {
  return publishReplayed(connection, bytes, options);
}
export function drain(replies: RecordRing): Uint8Array[] {
  const records: Uint8Array[] = [];
  const scratch = new Uint8Array(replies.capacity);
  for (;;) {
    const result = replies.readInto(scratch);
    if (result.kind === "empty" || result.kind === "terminal") return records;
    expect(result.kind).toBe("record");
    if (result.kind === "record") records.push(scratch.slice(0, result.bytes));
  }
}
/** A fake WebGPU object: its members are methods tests may record, replace or spy on. */
export type FakeMethods = Record<string, (...args: unknown[]) => unknown>;

/** The fake device's methods, plus the queue and loss promise it holds as data. */
type FakeDevice = FakeMethods & { readonly queue: FakeMethods; readonly lost: Promise<unknown> };

export class RecordingTarget {
  readonly calls: { receiver: string; member: string; args: readonly unknown[] }[] = [];
  readonly root: FakeMethods;
  readonly adapter: FakeMethods;
  readonly device: FakeDevice;
  readonly queue: FakeMethods;
  readonly encoder: FakeMethods;
  readonly pass: FakeMethods;
  readonly texture: FakeMethods;
  readonly pipeline = { tag: "pipeline" };
  readonly shader = { tag: "shader" };
  readonly buffer = { tag: "command-buffer" };
  readonly view = { tag: "texture-view" };
  readonly loss = deferred<unknown>();
  readonly listeners = new Set<unknown>();
  constructor() {
    this.pass = this.#object("pass", { setPipeline: () => {}, draw: () => {}, end: () => {} });
    this.encoder = this.#object("encoder", {
      beginRenderPass: () => this.pass,
      finish: () => this.buffer,
    });
    this.queue = this.#object("queue", { submit: () => {} });
    this.texture = this.#object("texture", { createView: () => this.view, destroy: () => {} });
    this.device = Object.assign(
      this.#object("device", {
        createShaderModule: () => this.shader,
        createRenderPipeline: () => this.pipeline,
        createCommandEncoder: () => this.encoder,
        destroy: () => {},
        pushErrorScope: () => {},
        popErrorScope: () => Promise.resolve(null),
        addEventListener: (_name, listener) => {
          if (typeof listener === "function") this.listeners.add(listener);
        },
        removeEventListener: (_name, listener) => {
          if (typeof listener === "function") this.listeners.delete(listener);
        },
      }),
      { queue: this.queue, lost: this.loss.promise },
    );
    this.adapter = this.#object("adapter", { requestDevice: () => Promise.resolve(this.device) });
    this.root = this.#object("gpu", { requestAdapter: () => Promise.resolve(this.adapter) });
  }
  #object(receiver: string, methods: FakeMethods): FakeMethods {
    const object: FakeMethods = {};
    for (const [member, action] of Object.entries(methods)) {
      object[member] = (...args: unknown[]) => {
        this.calls.push({ receiver, member, args });
        return action(...args);
      };
    }
    return object;
  }
}
export async function openDevice(connection: GpuConnection): Promise<void> {
  send(
    connection,
    command("instance.request_adapter", {
      result: handle(2),
      token: 1,
      receiver: ROOT,
      options: null,
    }),
  );
  await settle();
  send(
    connection,
    command("adapter.request_device", {
      result: handle(3),
      token: 2,
      receiver: handle(2),
      descriptor: null,
    }),
  );
  await settle();
}

export function workerRequest(worker: Worker, message: unknown): Promise<unknown> {
  const reply = deferred<unknown>();
  const receive = (event: MessageEvent<unknown>) => reply.resolve(event.data);
  const fail = (event: ErrorEvent) => reply.reject(new Error(event.message));
  const timer = setTimeout(() => reply.reject(new Error("GPU core worker did not respond")), 3000);
  const cleanup = () => {
    clearTimeout(timer);
    worker.removeEventListener("message", receive);
    worker.removeEventListener("error", fail);
  };
  worker.addEventListener("message", receive);
  worker.addEventListener("error", fail);
  try {
    worker.postMessage(message);
  } catch (error) {
    reply.reject(error);
  }
  return reply.promise.finally(cleanup);
}
