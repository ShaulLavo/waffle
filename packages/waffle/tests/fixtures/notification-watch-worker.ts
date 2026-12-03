import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";

globalThis.onmessage = ({ data }: MessageEvent<VfsConnection>) => {
  const fs = new VfsRuntimeClient(data);
  const watch = fs.watches.open(fs.preopen("/"), true, 1);
  globalThis.postMessage({ type: "ready" });
  globalThis.onmessage = () => {
    fs.watches.close(watch);
    fs.dispose();
    globalThis.postMessage({ type: "stopped" });
  };
};
