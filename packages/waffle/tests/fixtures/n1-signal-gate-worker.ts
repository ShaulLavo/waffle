import { NET_WORD_ARG2, NET_WORD_OP, NetOp } from "../../browser/net/socket-lane-layout.js";
import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js";
import type { RuntimeWorkerRequest } from "../../browser/worker.js";

interface GatedWorkerRequest extends RuntimeWorkerRequest {
  readonly signalGate?: SharedArrayBuffer;
}

interface HeldPost {
  readonly port: MessagePort;
  readonly args: unknown[];
}

const GATE_WAIT = 0;

const origPost = MessagePort.prototype.postMessage;
let activePort: MessagePort | undefined;
let activeWords: Int32Array | undefined;
let activeGate: Int32Array | undefined;
let lastRecvCallId = 0;
let heldFrame2: HeldPost | undefined;

function shouldHoldFrame2(port: MessagePort, message: unknown): boolean {
  if (activePort !== port || !activeWords || !activeGate) return false;
  if (typeof message !== "object" || message === null) return false;
  if ((message as { type?: unknown }).type !== "request") return false;
  if (Atomics.load(activeWords, NET_WORD_OP) !== NetOp.RECV) return false;
  const callId = Atomics.load(activeWords, NET_WORD_ARG2);
  const isSecondFrame = callId !== 0 && callId === lastRecvCallId;
  lastRecvCallId = callId;
  if (!isSecondFrame) return false;
  // Wait for SIGUSR1 publication, then hold the request until waitReply() posts its real cancel
  // so NET_WORD_CANCEL === 1 is guaranteed visible before the router ever sees Frame 2.
  while (Atomics.load(activeGate, 0) === GATE_WAIT) {
    Atomics.wait(activeGate, 0, GATE_WAIT);
  }
  Atomics.store(activeGate, 0, GATE_WAIT);
  return true;
}

function flushHeldOnCancel(port: MessagePort, message: unknown): void {
  if (!heldFrame2 || activePort !== port) return;
  if (typeof message !== "object" || message === null) return;
  if ((message as { type?: unknown }).type !== "cancel") return;
  const held = heldFrame2;
  heldFrame2 = undefined;
  Reflect.apply(origPost, held.port, held.args);
}

MessagePort.prototype.postMessage = function postMessage(
  this: MessagePort,
  message: unknown,
  ...rest: unknown[]
): void {
  const args = [message].concat(rest);
  if (shouldHoldFrame2(this, message)) {
    heldFrame2 = { port: this, args };
    return;
  }
  flushHeldOnCancel(this, message);
  Reflect.apply(origPost, this, args);
};

const context = globalThis as unknown as {
  onmessage: (event: MessageEvent<GatedWorkerRequest | ObservedPreview1Bootstrap>) => Promise<void>;
};
context.onmessage = async (event) => {
  try {
    const request = Array.isArray(event.data) ? (event.data[0] as GatedWorkerRequest) : event.data;
    if (request.socketLane && request.signalGate) {
      activePort = request.socketLane.port;
      activeWords = new Int32Array(request.socketLane.lane);
      activeGate = new Int32Array(request.signalGate);
    }
    const implementation = await import("../../browser/worker.js");
    if (Array.isArray(event.data)) {
      await implementation.bootstrapObservedPreview1(event.data);
      return;
    }
    await implementation.bootstrapPreview1(event.data);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
};
