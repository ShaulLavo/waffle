// Entry for the Node host conformance `worker-scope` case (tests/node-host/runner.ts): echoes messages and reports what its scope provides.
const scope = globalThis as unknown as {
  self: unknown;
  crossOriginIsolated: boolean;
  name: string;
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

/** Enough queued messages that some are still undelivered when the parent terminates. */
const FLOOD = 2000;
let errors = 0;
let rejections = 0;
scope.addEventListener("error", () => {
  errors += 1;
});
// Handled here, as a browser scope's listener can, so the rejection is not reported.
scope.addEventListener("unhandledrejection", (event) => {
  rejections += 1;
  event.preventDefault();
});

scope.onmessage = ({ data }) => {
  if (data === "throw") {
    setTimeout(() => {
      throw new Error("thrown in the worker");
    });
    return;
  }
  if (data === "reject") {
    void Promise.reject(new Error("rejected in the worker"));
    return;
  }
  if (data === "flood") {
    for (let count = 0; count < FLOOD; count++) scope.postMessage(count);
    return;
  }
  if (data === "exit") {
    process.exit(3);
  }
  scope.postMessage({
    echo: data,
    self: scope.self === globalThis,
    isolated: scope.crossOriginIsolated,
    name: scope.name,
    errors,
    rejections,
    // The runner's `--import` hooks reached this thread with the parent's execArgv.
    hooks: Symbol.for("waffle.node-host.loaded-modules") in globalThis,
    // The parent's V8 flags reached this thread too.
    heapFlag: process.execArgv.includes("--max-old-space-size=4096"),
  });
};
