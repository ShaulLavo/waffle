import { describeFailure, failStart } from "../owner-record.ts";
import type { OwnerControlMessage } from "../../proc/owner/service.ts";
import type { OwnerWatchSetup } from "../owner-watch.ts";

/**
 * The bootstrap of the harness's owner thread, for tests whose guest client spawns with the
 * blocking `spawn`. It imports nothing that can fail to load: once the harness's `watch` setup
 * arrives it loads the owner service (`owner-harness-service.ts`), and a failure to load or
 * start it is written to the shared diagnostic and marks the start failed. The harness waits
 * for that start before a guest may block on the owner, so a failed start throws its own error
 * instead of leaving the guest parked. Messages that arrive meanwhile wait for the service.
 *
 * An `echo` returns after every launch the owner already posted, because each spawn without a
 * kernel call finishes within the turn that claimed it.
 */
declare const self: Worker;
type HarnessMessage = OwnerControlMessage | OwnerWatchSetup | { type: "echo"; id: number };

let handle: ((message: OwnerControlMessage) => void) | undefined;
const waiting: HarnessMessage[] = [];
self.onmessage = (event: MessageEvent) => {
  const message = event.data as HarnessMessage;
  if (message.type === "watch") {
    void start(message);
    return;
  }
  if (handle) dispatch(handle, message);
  else waiting.push(message);
};

async function start(setup: OwnerWatchSetup): Promise<void> {
  let serve: (message: OwnerControlMessage) => void;
  try {
    const module = (await import(setup.module)) as typeof import("./owner-harness-service.ts");
    serve = module.serveOwner(setup);
  } catch (error) {
    failStart(setup.ready, setup.diagnostic, describeFailure(error));
    return;
  }
  handle = serve;
  for (const message of waiting.splice(0)) dispatch(serve, message);
}

function dispatch(serve: (message: OwnerControlMessage) => void, message: HarnessMessage): void {
  if (message.type === "echo") self.postMessage(message);
  else if (message.type !== "watch") serve(message);
}
