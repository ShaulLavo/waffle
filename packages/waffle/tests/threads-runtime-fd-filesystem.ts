import { VfsOpcode } from "../vfs/transport/lane-layout.ts";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.ts";
import { installVfsKernelWorker } from "../vfs/worker/kernel-worker.ts";
import type { DescriptorCase } from "./threads-runtime-fd-module.ts";

/** The runtime's real kernel Worker, holding one selected guest file operation at dispatch. */
interface HeldRequest {
  readonly opcode: number;
  readonly arg1: bigint;
  readonly arg2: bigint;
}
type Handler = (
  this: VfsKernelDispatcher,
  state: unknown,
  req: HeldRequest,
  ...rest: unknown[]
) => Promise<void>;

const released = Promise.withResolvers<void>();
let selected: DescriptorCase | undefined;
let reads = 0;
let held = false;

async function hold(operation: DescriptorCase, args: number[]): Promise<void> {
  held = true;
  self.postMessage({ kind: "fd-held", operation, args });
  await released.promise;
  self.postMessage({ kind: "fd-released" });
}

/** The second two-byte positioned read at offset 0, or the positioned write at offset 0. */
function holdFor(req: HeldRequest): Promise<void> | undefined {
  if (held || selected === undefined) return;
  const offset = Number(req.arg1);
  if (selected === "read" && req.opcode === VfsOpcode.PREAD && req.arg2 === 2n && offset === 0)
    return ++reads === 2 ? hold("read", [2, offset]) : undefined;
  if (selected === "write" && req.opcode === VfsOpcode.PWRITE && offset === 0)
    return hold("write", [offset]);
}

for (const name of ["handleRead", "handleWrite"]) {
  const original = Reflect.get(VfsKernelDispatcher.prototype, name) as Handler;
  Reflect.set(VfsKernelDispatcher.prototype, name, async function (
    this: VfsKernelDispatcher,
    state: unknown,
    req: HeldRequest,
    ...rest: unknown[]
  ) {
    await holdFor(req);
    return original.call(this, state, req, ...rest);
  } satisfies Handler);
}

const scope = self as unknown as Parameters<typeof installVfsKernelWorker>[0];
installVfsKernelWorker(scope);
const receive = scope.onmessage;
scope.onmessage = (event: MessageEvent) => {
  const data: unknown = event.data;
  if (data && typeof data === "object" && "kind" in data) {
    if (data.kind === "fd-release") return released.resolve();
    if (data.kind === "fd-arm" && "selected" in data) {
      if (data.selected !== "read" && data.selected !== "write") throw new Error("invalid fd case");
      selected = data.selected;
      self.postMessage({ kind: "fd-armed" });
      return;
    }
  }
  receive?.call(scope, event);
};
