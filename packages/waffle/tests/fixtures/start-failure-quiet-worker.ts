import { detachKernelDescriptors } from "./kernel-less-filesystem.js";
import { bootstrap, type RuntimeWorkerRequest } from "../../browser/worker.js";

export interface QuietFailureRequest extends RuntimeWorkerRequest {
  stage: "missing-start" | "adapter-entry" | "parent";
}

declare const self: {
  onmessage: (event: MessageEvent<QuietFailureRequest>) => void;
  postMessage(message: unknown): void;
};

self.onmessage = ({ data }) => {
  void bootstrap(data, {
    setup({ fs }) {
      detachKernelDescriptors(fs);
      fs.preopen = () => 1;
      fs.retain = (handle) => handle;
      fs.release = () => {};
    },
    instantiated() {
      if (data.stage === "adapter-entry") throw new Error("quiet adapter entry rejected");
    },
    async run({ instance }) {
      if (data.stage !== "parent") throw new Error("failed child reached executable entry");
      const process = instance.exports as Record<string, (...args: number[]) => number>;
      const memory = instance.exports.memory as WebAssembly.Memory;
      const request = new TextEncoder().encode(
        JSON.stringify({
          executable: "lazy-loader",
          argv: [],
          env: {},
          cwd: "/",
          job: -1,
          fds: [
            { parent: 1, child: 1 },
            { parent: 2, child: 2 },
          ],
        }),
      );
      new Uint8Array(memory.buffer).set(request, 1024);
      const pid = process.spawn!(1024, request.length);
      if (pid <= 0) throw new Error(`grandchild spawn failed: ${pid}`);
      const view = new DataView(memory.buffer);
      let result = process.waitid!(1, pid, 5 | 0x01000000, 32);
      while (result === 0 && view.getInt32(32, true) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        result = process.waitid!(1, pid, 5 | 0x01000000, 32);
      }
      const startErrno = process.start_status!(pid);
      const consumed = process.waitid!(1, pid, 5, 32);
      if (
        result !== 0 ||
        consumed !== 0 ||
        startErrno !== 29 ||
        view.getInt32(32, true) !== pid ||
        view.getInt32(36, true) !== 1 ||
        view.getInt32(40, true) !== 126
      )
        throw new Error("grandchild did not return typed START_FAILED EIO");
      self.postMessage({ type: "quiet-grandchild-result", pid, errno: 29 });
      return 0;
    },
  });
};
