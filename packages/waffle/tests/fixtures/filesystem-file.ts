import { SharedFilesystem } from "../../browser/shared-fs.js";
import { VfsRuntimeClient } from "../../vfs/runtime-bridge.js";

export async function filesystemFileFixture(cleanups: (() => void | Promise<void>)[]) {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../../browser/fs-worker.ts", import.meta.url),
  });
  await page.writeFile("/file", new TextEncoder().encode("abcdef"));
  const client = new VfsRuntimeClient(page.fork());
  const root = client.preopen("/");
  const resolved = client.resolve(root, "file");
  if (typeof resolved === "number") throw new Error(`resolve failed: ${resolved}`);
  const handle = resolved.node;
  if (handle === undefined) throw new Error("file not found");
  client.retain(handle);
  cleanups.push(async () => {
    client.dispose();
    await page.dispose();
  });
  return { page, client, handle };
}
