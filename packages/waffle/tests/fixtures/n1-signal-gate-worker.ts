import { NET_WORD_ARG2, NET_WORD_OP, NetOp } from "../../browser/net/socket-lane-layout.js";
import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js";
import type { RuntimeWorkerRequest } from "../../browser/worker.js";

interface GatedWorkerRequest extends RuntimeWorkerRequest {
  readonly signalGate?: SharedArrayBuffer;
}

const GATE_WAIT = 0;

const origPost = MessagePort.prototype.postMessage;
let activePort: MessagePort | undefined;
let activeWords: Int32Array | undefined;
let activeGate: Int32Array | undefined;
let lastRecvCallId = 0;

function gateSecondRecvFrame(port: MessagePort, message: unknown): void {
  if (activePort !== port || !activeWords || !activeGate) return;
  if (typeof message !== "object" || message === null) return;
  if ((message as { type?: unknown }).type !== "request") return;
  if (Atomics.load(activeWords, NET_WORD_OP) !== NetOp.RECV) return;
  const callId = Atomics.load(activeWords, NET_WORD_ARG2);
  if (callId !== 0 && callId === lastRecvCallId) {
    // Pause Frame 2 of a multi-frame recv until the test finishes publishing SIGUSR1.
    while (Atomics.load(activeGate, 0) === GATE_WAIT) {
      Atomics.wait(activeGate, 0, GATE_WAIT);
    }
    Atomics.store(activeGate, 0, GATE_WAIT);
  }
  lastRecvCallId = callId;
}

MessagePort.prototype.postMessage = function postMessage(
  this: MessagePort,
  message: unknown,
  ...rest: unknown[]
): void {
  gateSecondRecvFrame(this, message);
  Reflect.apply(origPost, this, [message].concat(rest));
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
