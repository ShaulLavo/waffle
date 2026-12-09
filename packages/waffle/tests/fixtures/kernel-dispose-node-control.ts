import { SharedFilesystem } from "../../browser/shared-fs.js";
import { installExecNodeWorkers } from "./exec-node-host.js";

// Disposes a ready filesystem and leaves nothing else running. Node drops a terminated thread's
// locks without granting them to waiters in other threads, so the kernel's exit lock never
// reaches the page. The proof must still come before the event loop drains, or Node exits with
// `dispose()` pending.

installExecNodeWorkers();
const filesystem = new SharedFilesystem({
  storage: "memory",
  worker: () => new Worker(process.argv[2]!),
});
await filesystem.ready();
let outcome = "pending";
filesystem.dispose().then(
  () => (outcome = "resolved"),
  (error: unknown) => (outcome = `rejected: ${String(error)}`),
);
process.once("beforeExit", () =>
  console.log(JSON.stringify({ outcome, status: filesystem.state.status })),
);
