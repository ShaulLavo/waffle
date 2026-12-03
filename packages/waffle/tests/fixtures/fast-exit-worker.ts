import { bootstrap, type RuntimeWorkerRequest } from "../../browser/worker.js";

// Exits as soon as it is instantiated, without returning to its event loop in between: the
// broker sees the exit while the transferred ports may still be entangling.
globalThis.onmessage = ({ data }: MessageEvent<RuntimeWorkerRequest>) => {
  void bootstrap(data, { run: (_context, exited) => exited ?? 0 });
};
