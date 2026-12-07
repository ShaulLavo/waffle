import { OwnerAttachmentPort } from "../../proc/owner/attachment.js";
import { OwnerRequestLane, type OwnerRequestArea } from "../../proc/owner/lane.js";
import type { PipeEndpointHandle } from "../../proc/pipes.js";

export interface DeliveryRun {
  readonly port: MessagePort;
  /** The image's owner request area: what it counted, as the page's drain reads it. */
  readonly area: OwnerRequestArea;
  readonly doorbell: SharedArrayBuffer;
  /** A word nothing changes, to block on. */
  readonly park: SharedArrayBuffer;
  readonly run: number;
  readonly blocked: boolean;
  /** Count the attachment without posting it, as if the engine had dropped it. */
  readonly missing: boolean;
}

let armed: DeliveryRun | undefined;

// Armed first with the port, then told to go by a plain message, so nothing it needs is still
// in flight when the page stops yielding. Like a guest's spawn, it posts a launch attachment,
// marks it, and publishes the request; then it posts and counts one pipe notice, and stays
// busy as a running guest would until the page terminates it.
globalThis.onmessage = ({ data }: MessageEvent<DeliveryRun | "go">) => {
  if (data !== "go") {
    armed = data;
    globalThis.postMessage("armed");
    return;
  }
  const run = armed!;
  const lane = new OwnerRequestLane(run.area, run.doorbell);
  const port = new OwnerAttachmentPort(run.port, () => lane.announce());
  // Publishing marks the attachment posted; a missing run marks it without posting it.
  lane.publish(new Uint8Array(0), (id) => {
    if (!run.missing)
      port.postAttach(id, {
        entries: [{ kind: "pipe", fdflags: new SharedArrayBuffer(4) }],
        data: { run: run.run },
      });
  });
  port.postPipe({
    id: `pipe-${run.run}`,
    ring: new SharedArrayBuffer(64),
  } as unknown as PipeEndpointHandle);
  const park = new Int32Array(run.park);
  if (run.blocked) for (;;) Atomics.wait(park, 0, 0);
  for (;;) Atomics.load(park, 0);
};
globalThis.postMessage("ready");
