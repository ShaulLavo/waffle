import { bootstrap, preview1Executor, type RuntimeWorkerRequest } from "../../browser/worker.js";

// A preview1 Worker whose guest imports `env.memory`. Only an imported memory is bound before
// instantiation, so a host call from a Wasm start section can read and write guest memory.
const context = globalThis as unknown as {
  onmessage: (event: MessageEvent<RuntimeWorkerRequest>) => Promise<void>;
};
context.onmessage = async (event) => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  await bootstrap(event.data, { ...preview1Executor, namespaces: () => ({ env: { memory } }) });
};
