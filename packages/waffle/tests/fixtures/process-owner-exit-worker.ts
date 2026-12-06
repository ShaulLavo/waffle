import { ProcessOwnerService, type OwnerControlMessage } from "../../proc/owner/service.js";
import type { OwnerRoot } from "../../proc/owner/spawn.js";

const service = new ProcessOwnerService({ postMessage: (message) => self.postMessage(message) });
const roots = Reflect.get(service, "roots") as Map<number, OwnerRoot>;

self.onmessage = ({ data }: MessageEvent<OwnerControlMessage | { type: "spin"; key: number }>) => {
  if (data.type !== "spin") return service.handle(data);
  const root = roots.get(data.key);
  if (!root) throw new Error("The process owner did not register the root");
  const words = new Int32Array(root.directory, root.directory.byteLength - 8);
  while (Atomics.load(words, 1) === 0) Atomics.add(words, 0, 1);
};
