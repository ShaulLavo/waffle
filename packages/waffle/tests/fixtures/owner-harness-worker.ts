import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../../proc/owner/service.ts";
import { OWNER_PROGRESS, OwnerProgress, type OwnerWatchSetup } from "../owner-watch.ts";

/**
 * The production process owner on its own thread, for tests whose guest client spawns with the
 * blocking `spawn`. An `echo` returns after every launch the owner already posted, because each
 * spawn without a kernel call finishes within the turn that claimed it. The harness's `watch`
 * message comes first; with it this thread counts its progress for the harness watchdog.
 */
declare const self: Worker;
let progress: OwnerProgress | undefined;
const service = new ProcessOwnerService({
  postMessage(message: OwnerPageMessage) {
    self.postMessage(message);
    // The page faults the owner on this message; here it shares a thread with blocked guests.
    if (message.type === "fault") progress?.fault();
  },
});
self.addEventListener("error", () => escaped());
self.addEventListener("unhandledrejection", () => escaped());
self.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | OwnerControlMessage
    | OwnerWatchSetup
    | { type: "echo"; id: number };
  if (message.type === "echo") {
    self.postMessage(message);
    return;
  }
  if (message.type === "watch") {
    progress = new OwnerProgress(message);
    return;
  }
  observe(message);
  service.handle(message);
};

function observe(message: OwnerControlMessage): void {
  if (!progress) return;
  const watched = progress;
  if (message.type === "root") watched.directory(message.directory);
  if (message.type !== "image") return;
  watched.count(OWNER_PROGRESS.IMAGES);
  watched.directory(message.directory);
  message.port?.addEventListener("message", () => watched.count(OWNER_PROGRESS.DELIVERED));
}

/** An error escaped the owner's handlers: it serves nothing more, as a faulted owner. */
function escaped(): void {
  progress?.count(OWNER_PROGRESS.ERRORS);
  progress?.fault();
}
