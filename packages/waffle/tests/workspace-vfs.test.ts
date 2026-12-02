import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";

test("public filesystem writes and reads nested files", async () => {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  });
  try {
    await fs.mkdirp("/workspace/dir");
    await fs.writeFile("/workspace/dir/file", new TextEncoder().encode("hello"));
    expect(new TextDecoder().decode(await fs.readFile("/workspace/dir/file"))).toBe("hello");
    expect(await fs.stat("/workspace/dir/file")).not.toBeNull();
  } finally {
    await fs.dispose();
  }
});
