import assert from "node:assert/strict";
import {
  MAX_RUNTIME_OPFS_HANDLES,
  OpfsExtentDisk,
  OpfsHandleBudget,
  configureRuntimeOpfsHandleBudget,
} from "../../vfs/diskfs/index.js";
import type { OpfsIoRequest } from "../../vfs/diskfs/opfs-io-worker.js";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";

configureRuntimeOpfsHandleBudget(MAX_RUNTIME_OPFS_HANDLES);
assert.throws(
  () => configureRuntimeOpfsHandleBudget(32),
  (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EBUSY,
);

const first = new MessageChannel();
const second = new MessageChannel();
for (const { port2 } of [first, second]) {
  port2.onmessage = ({ data }: MessageEvent<OpfsIoRequest>) => {
    port2.postMessage({ id: data.id, ok: true });
  };
}

try {
  const disk = await OpfsExtentDisk.open({
    port: first.port1,
    dirName: "first",
    incarnation: 1,
    maxHandles: 40,
  });
  try {
    await assert.rejects(
      OpfsExtentDisk.open({
        port: second.port1,
        dirName: "second",
        incarnation: 1,
        maxHandles: 26,
        handleBudget: new OpfsHandleBudget(32),
      }),
      (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EMFILE,
    );
  } finally {
    await disk.close();
  }
} finally {
  for (const { port1, port2 } of [first, second]) {
    port1.close();
    port2.close();
  }
}
