import { startPage } from "../../testing/page-runner/page-main.js";
import { cleanupStorage } from "../../testing/page-runner/storage-cleanup.js";
import { record } from "../../testing/page-runner/protocol.js";

declare const PEER_CONTROL: string;
declare global {
  interface Window {
    /** Asks the peer to discard its heartbeats once the host has admitted it. */
    __dropHeartbeats?: boolean;
    /** Heartbeats the collector answered while this peer was healthy. */
    __heartbeatsDelivered?: number;
  }
}
const mode = PEER_CONTROL;
const post = globalThis.fetch.bind(globalThis);
const heartbeatModes = ["peer-inactive-heartbeat", "peer-heartbeat-early-arm"];
let held = false;
const delivered = Promise.withResolvers<void>();
window.__heartbeatsDelivered = 0;
// The early-arm control requests the fault while the peer is still starting.
if (mode === "peer-heartbeat-early-arm") window.__dropHeartbeats = true;

/** The page stops heartbeats only after its own admission: `peer-ready` was acknowledged. */
function dropping(): boolean {
  return window.__dropHeartbeats === true && window.__hostCase?.phase === "driving";
}

/** Holds a request until its sender gives up, as a hello that never reaches the host. */
function withheld(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function heartbeat(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // A live reply keeps the page reporter healthy; only the host stops hearing from this peer.
  if (dropping()) return Response.json({ kind: "live", retire: false });
  const response = await post(input, init);
  if (response.ok) {
    window.__heartbeatsDelivered = (window.__heartbeatsDelivered ?? 0) + 1;
    delivered.resolve();
  }
  return response;
}

if (["peer-ack-held", "peer-ack-lost", "peer-hello-held"].concat(heartbeatModes).includes(mode)) {
  Reflect.set(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const peer = window.__suiteConfiguration.role === "peer";
    const kind = record(body) ? body.kind : undefined;
    if (heartbeatModes.includes(mode) && peer && kind === "heartbeat")
      return heartbeat(input, init);
    if (mode === "peer-hello-held" && peer && kind === "hello") return withheld(init?.signal);
    const response = await post(input, init);
    if (kind !== "transition-ready") return response;
    if (mode === "peer-ack-held" && !held) {
      held = true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (mode === "peer-ack-lost") throw new Error("CONTROL_ACK_LOST");
    return response;
  });
}
startPage({
  list: async () => ["peer"],
  run: {
    kind: "host",
    // The early-arm peer stays unready until a healthy heartbeat reached the host, so the
    // requested fault is pending across its whole startup.
    peer: async () => {
      if (mode === "peer-heartbeat-early-arm") await delivered.promise;
    },
    teardown: async () => ({ coordinator: true }),
  },
  finish: cleanupStorage,
});
