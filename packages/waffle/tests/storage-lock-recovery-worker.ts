import { PersistentBackend } from "../fs/storage/persistent.js";

// Gate only recovery. Storage still opens through the real production worker,
// allocating its real IndexedDB epoch and holding the actual workspace Web Lock.
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => unknown) | null;
  postMessage(message: unknown): void;
};
let release!: () => void;
const gate = new Promise<void>((resolve) => {
  release = resolve;
});
const open = PersistentBackend.open;
PersistentBackend.open = async (...args: Parameters<typeof PersistentBackend.open>) => {
  if (new URL(location.href).searchParams.has("recovered")) {
    const backend = await open.apply(PersistentBackend, args);
    const dispose = backend.dispose.bind(backend);
    backend.dispose = () => {
      dispose();
      scope.postMessage({ type: "probe-backend-disposed" });
    };
    // Hold the completed backend, including its durable identity reservation,
    // before the production factory receives it.
    scope.postMessage({ type: "probe-recovered" });
    await gate;
    return backend;
  }
  scope.postMessage({ type: "probe-recovery" });
  await gate;
  return open.apply(PersistentBackend, args);
};

await import("../browser/fs-worker.js");
const receive = scope.onmessage;
if (!receive) throw new Error("Production filesystem worker did not install a message handler");
declare const RETAINED_WORKER_CONTROL: string;
scope.onmessage = (event) => {
  if (typeof event.data?.probeRetainedWorker === "string" && event.ports.length === 1) {
    const mode = typeof RETAINED_WORKER_CONTROL === "undefined" ? "" : RETAINED_WORKER_CONTROL;
    const port = event.ports[0];
    if (!port || mode === "retained-worker-no-handler") return;
    port.postMessage({
      nonce: mode === "retained-worker-replay" ? "prior-nonce" : event.data.probeRetainedWorker,
      pathname: location.pathname,
      matches: location.pathname === "/recovery-fs-worker.js",
    });
    port.close();
    return;
  }
  if (event.data?.probeReleaseRecovery === true) {
    release();
    scope.postMessage({ type: "probe-recovery-released" });
    return;
  }
  const result = receive.call(globalThis, event);
  // Emit only after the production dispose handler has synchronously received
  // the request and aborted startup. This is a barrier, not an inferred delay.
  if (event.data?.dispose === true) scope.postMessage({ type: "probe-dispose-received" });
  return result;
};
