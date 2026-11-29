import { FilesystemClient, type FilesystemConnection } from "../../fs/index.js";

function resolveAndRelease(client: FilesystemClient): [number, number] {
  const root = client.preopen("/");
  const lease = client.resolveCooperative(root, "dir/file", true, {
    expectedAlias: null,
    machineId: true,
  });
  if (typeof lease === "number") throw new Error(`cooperative lookup returned errno ${lease}`);
  const { result } = lease;
  try {
    if (result.kind !== "inode" || result.parent === undefined || result.node === undefined)
      throw new Error("expected a physical parent and inode");
    if (client.removePath(result, false) !== 0) throw new Error("fixture unlink failed");
    const directory = client.resolve(root, "dir");
    if (typeof directory === "number" || client.removePath(directory, true) !== 0)
      throw new Error("fixture rmdir failed");
    const parent = client.stat(result.parent);
    const inode = client.stat(result.node);
    if (
      parent.kind !== "directory" ||
      parent.nlink !== 0 ||
      inode.kind !== "file" ||
      inode.nlink !== 0
    )
      throw new Error("expected both unlinked handles to be live through the client lease");
  } finally {
    lease.release();
  }
  // Wait for the service to process the trim messages before inspecting the backend.
  client.call("flush");
  return [result.parent, result.node];
}

self.onmessage = ({ data }: MessageEvent<FilesystemConnection>) => {
  const client = new FilesystemClient(data);
  try {
    self.postMessage(resolveAndRelease(client));
  } finally {
    client.dispose();
  }
};
