import type { RuntimeWorkerRequest } from "./worker.js";
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js";

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap>,
  ) => Promise<void>;
};
context.onmessage = async (event) => {
  try {
    const implementation = await import("./worker.js");
    if (Array.isArray(event.data)) {
      await implementation.bootstrapObservedPreview1(event.data);
      return;
    }
    await implementation.bootstrapPreview1(event.data);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
};
