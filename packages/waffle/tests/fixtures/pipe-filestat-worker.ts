import { detachKernelDescriptors } from "./kernel-less-filesystem.js";
import { bootstrap, type RuntimeWorkerRequest } from "../../browser/worker.js";
import {
  assertPipeFilestat,
  pipeReadRights,
  pipeWriteRights,
  type PipeFilestatGuest,
} from "./pipe-filestat-guest.js";

declare const self: {
  onmessage: (event: MessageEvent<RuntimeWorkerRequest>) => void;
  postMessage(message: unknown): void;
};
self.onmessage = ({ data }) => {
  void bootstrap(
    data,
    {
      setup({ fs }) {
        detachKernelDescriptors(fs);
        fs.preopen = () => 1;
        fs.retain = (handle) => handle;
        fs.release = () => {};
      },
      run({ instance, wasi }) {
        const guest = instance.exports as unknown as PipeFilestatGuest;
        assertPipeFilestat(guest, 17, pipeReadRights);
        assertPipeFilestat(guest, 18, pipeWriteRights);
        const duplicate = guest.dup(17);
        if (guest.fd_kind(duplicate) !== 1) throw new Error("inherited duplicate lost pipe kind");
        wasi.descriptors.close(17);
        if (guest.fd_kind(17) !== -8 || guest.fd_kind(duplicate) !== 1)
          throw new Error("closing inherited pipe changed duplicate kind");
        return 0;
      },
    },
    { crossOriginIsolated: true, postMessage: (message) => self.postMessage(message) },
  );
};
