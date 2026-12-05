import { afterEach } from "bun:test";
import { TestVfs } from "../vfs-test-fs.js";

/**
 * A factory for test filesystems that closes each one after the test that made it. Call it once at
 * a test file's top level.
 */
export function closedAfterEachTest(): () => TestVfs {
  const open: TestVfs[] = [];
  afterEach(() => {
    for (const fs of open.splice(0)) fs.close();
  });
  return () => {
    const fs = new TestVfs();
    open.push(fs);
    return fs;
  };
}
