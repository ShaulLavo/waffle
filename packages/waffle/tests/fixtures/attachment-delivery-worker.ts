import { OwnerAttachmentPort } from "../../proc/owner/attachment.js";
import type { PipeEndpointHandle } from "../../proc/pipes.js";

export interface DeliveryRun {
  readonly port: MessagePort;
  /** Word 0: both messages posted. Word 1: the notice counted. Word 2: never changes. */
  readonly words: SharedArrayBuffer;
  readonly run: number;
  readonly mode: "blocked" | "spinning";
}

let armed: DeliveryRun | undefined;

// Armed first with the port, then told to go by a plain message, so nothing it needs is still
// in flight when the page stops yielding. It posts one launch attachment and one pipe notice
// on the image's attachment port through the real guest wrapper, then stays busy as a running
// guest would until the page terminates it.
globalThis.onmessage = ({ data }: MessageEvent<DeliveryRun | "go">) => {
  if (data !== "go") {
    armed = data;
    globalThis.postMessage("armed");
    return;
  }
  const run = armed!;
  const words = new Int32Array(run.words);
  const port = new OwnerAttachmentPort(run.port, () => Atomics.store(words, 1, 1));
  port.postAttach(1, {
    entries: [{ kind: "pipe", fdflags: new SharedArrayBuffer(4) }],
    data: { run: run.run },
  });
  port.postPipe({
    id: `pipe-${run.run}`,
    ring: new SharedArrayBuffer(64),
  } as unknown as PipeEndpointHandle);
  Atomics.store(words, 0, 1);
  if (run.mode === "blocked") for (;;) Atomics.wait(words, 2, 0);
  for (;;) Atomics.load(words, 2);
};
globalThis.postMessage("ready");
