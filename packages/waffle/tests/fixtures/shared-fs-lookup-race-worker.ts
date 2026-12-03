import { TmpfsDriver } from "../../vfs/tmpfs.js";
import { installVfsKernelWorker } from "../../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";

const scope = self as unknown as Parameters<typeof installVfsKernelWorker>[0];
let wallClockMs = 1_000;
Date.now = () => wallClockMs;
const host = installVfsKernelWorker(scope);
const receive = scope.onmessage;
scope.onmessage = (event: MessageEvent<KernelWorkerRequest>) => {
  if (event.data.type === "remove" && event.data.path === "/dir/temporary") wallClockMs++;
  receive?.(event);
};

const readDirectory = TmpfsDriver.prototype.readDirectory;
const decoder = new TextDecoder();
let renamed = false;
let removed = false;

TmpfsDriver.prototype.readDirectory = async function (...args) {
  const page = await readDirectory.apply(this, args);
  const names = page.entries.map((entry) => decoder.decode(entry.name));
  if (!renamed && names.includes("rename-me")) {
    renamed = true;
    const { response } = await host.handleRequest({
      id: 0,
      type: "rename",
      from: "/rename",
      to: "/moved",
    });
    if (!response.ok) throw new Error(response.message);
    const replacement = await host.handleRequest({
      id: 0,
      type: "writeFile",
      path: "/rename",
      bytes: new Uint8Array(),
    });
    if (!replacement.response.ok) throw new Error(replacement.response.message);
  }
  if (!removed && names.includes("gone")) {
    removed = true;
    const { response } = await host.handleRequest({ id: 0, type: "unlink", path: "/remove/gone" });
    if (!response.ok) throw new Error(response.message);
  }
  return page;
};
