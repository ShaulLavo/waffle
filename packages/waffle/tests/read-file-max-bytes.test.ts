import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { FileSizeLimitError } from "../vfs/runtime-bridge.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

describe("S17: bounded readFile({ maxBytes })", () => {
  test("memory runtime enforces exact maxBytes boundary, missing/dir/empty cases, and option validation", async () => {
    const filesystem = new SharedFilesystem({
      storage: "memory",
      worker: new URL("../browser/fs-worker.ts", import.meta.url),
    });
    try {
      await filesystem.writeFile("/empty", new Uint8Array(0));
      await filesystem.writeFile("/exact", new Uint8Array([1, 2, 3, 4]));

      expect(await filesystem.readFile("/missing", { maxBytes: 4 })).toBeUndefined();
      expect(await filesystem.readFile("/empty", { maxBytes: 0 })).toEqual(new Uint8Array(0));
      expect(await filesystem.readFile("/exact", { maxBytes: 4 })).toEqual(
        new Uint8Array([1, 2, 3, 4]),
      );

      const err = await filesystem
        .readFile("/exact", { maxBytes: 3 })
        .catch((error: unknown) => error);
      expect(err).toBeInstanceOf(FileSizeLimitError);
      expect(err).toMatchObject({
        code: "FILE_SIZE_LIMIT_EXCEEDED",
        path: "/exact",
        size: 4,
        maxBytes: 3,
      });

      const zeroErr = await filesystem
        .readFile("/exact", { maxBytes: 0 })
        .catch((error: unknown) => error);
      expect(zeroErr).toBeInstanceOf(FileSizeLimitError);

      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(filesystem.readFile("/exact", { maxBytes: bad })).rejects.toBeInstanceOf(
          RangeError,
        );
      }
    } finally {
      await filesystem.dispose();
    }
  });

  test("reading a directory returns undefined", async () => {
    const filesystem = new SharedFilesystem({
      storage: "memory",
      worker: new URL("../browser/fs-worker.ts", import.meta.url),
    });
    try {
      await filesystem.mkdirp("/dir");
      expect(await filesystem.readFile("/dir", { maxBytes: 4 })).toBeUndefined();
    } finally {
      await filesystem.dispose();
    }
  });

  test("enforces the limit after a file grows", async () => {
    const filesystem = new SharedFilesystem({
      storage: "memory",
      worker: new URL("../browser/fs-worker.ts", import.meta.url),
    });
    try {
      await filesystem.writeFile("/grow", new Uint8Array([1, 2, 3]));
      expect(await filesystem.readFile("/grow", { maxBytes: 4 })).toEqual(
        new Uint8Array([1, 2, 3]),
      );
      await filesystem.writeFile("/grow", new Uint8Array([9, 9, 9, 9, 9]));
      const error = await filesystem.readFile("/grow", { maxBytes: 4 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(FileSizeLimitError);
      expect(error).toMatchObject({
        code: "FILE_SIZE_LIMIT_EXCEEDED",
        path: "/grow",
        size: 5,
        maxBytes: 4,
      });
    } finally {
      await filesystem.dispose();
    }
  });
});
