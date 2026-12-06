import { createRuntime } from "../../runtime.js";
import { installExecNodeWorkers } from "./exec-node-host.js";

// Disposes a runtime whose owned kernel Worker exits, while the lock manager never answers the
// exit proof's query. Afterwards nothing is left but that proof: the process must reach
// `beforeExit` with the caller still waiting, not be held open until the caller's deadline.

installExecNodeWorkers();
const runtime = createRuntime({
  workers: { fs: () => new Worker(process.argv[2]!) },
  filesystem: { storage: "memory" },
});
await runtime.filesystem.ready();
const locks = navigator.locks;
locks.query = () => new Promise(() => {});
let outcome = "pending";
runtime.dispose().then(
  () => (outcome = "resolved"),
  (error: unknown) => (outcome = `rejected: ${String(error)}`),
);
process.once("beforeExit", () => console.log(JSON.stringify({ outcome })));
