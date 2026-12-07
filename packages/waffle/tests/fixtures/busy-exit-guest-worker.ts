import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js";
import { bootstrap, preview1Executor, type RuntimeWorkerRequest } from "../../browser/worker.js";

self.onmessage = async ({
  data,
}: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap>) => {
  const request = Array.isArray(data) ? data[0] : data;
  const directory = request.runtimeProcess?.directory;
  const words = directory ? new Int32Array(directory, directory.byteLength - 8) : undefined;
  await bootstrap(request, {
    ...preview1Executor,
    run() {
      if (!words) throw new Error("The busy guest fixture requires a process directory");
      while (Atomics.load(words, 1) === 0) Atomics.add(words, 0, 1);
      return 0;
    },
  });
};
