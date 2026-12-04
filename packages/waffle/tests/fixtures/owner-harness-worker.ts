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
 * message comes first: it starts the service and lets this thread count its progress for the
 * harness watchdog.
 */
declare const self: Worker;
let progress: OwnerProgress | undefined;
let service: ProcessOwnerService | undefined;
const page = {
  postMessage(message: OwnerPageMessage) {
    self.postMessage(message);
    // The page faults the owner on this message; here it shares a thread with blocked guests.
    if (message.type === "fault") progress?.escaped(`owner faulted: ${message.message}`);
  },
};
self.addEventListener("error", (event: ErrorEvent) =>
  progress?.escaped(describe(event.error ?? event.message)),
);
self.addEventListener("unhandledrejection", (event: Event) =>
  progress?.escaped(describe((event as PromiseRejectionEvent).reason)),
);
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
    service = new ProcessOwnerService(page, progress.barrier());
    return;
  }
  observe(message);
  service!.handle(message);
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

function describe(error: unknown): string {
  if (error instanceof Error) return `uncaught owner error: ${error.stack ?? error.message}`;
  return `uncaught owner error: ${String(error)}`;
}
