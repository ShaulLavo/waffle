import { validateRenameTrailingSlash } from "../engine-helpers.js";
import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { CallerContext, DirectoryEntry } from "../types.js";
import { encodeDirectoryEntries } from "./codec.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";

type PathOpRequest = Phase2OpRequest & { readonly auxLen: number };
import { LANE_PAYLOAD_BYTES, RenameFlagBit, StatFlagBit, VfsOpcode } from "./lane-layout.js";

/** Dispatch path-based namespace and directory opcodes (`MKDIR`, `UNLINK`, `RENAME`, `READDIR`, etc.). */
export async function dispatchPathOp(
  host: Phase2DispatchHost,
  pid: number,
  req: PathOpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.TRUNCATE:
      await handleTruncatePath(host, pid, req);
      return true;
    case VfsOpcode.MKDIR:
      await handleMkdir(host, pid, req);
      return true;
    case VfsOpcode.UNLINK:
      await handleUnlink(host, pid, req);
      return true;
    case VfsOpcode.RMDIR:
      await handleRmdir(host, pid, req);
      return true;
    case VfsOpcode.RENAME:
      await handleRename(host, pid, req);
      return true;
    case VfsOpcode.LINK:
      await handleLink(host, pid, req);
      return true;
    case VfsOpcode.SYMLINK:
      await handleSymlink(host, pid, req);
      return true;
    case VfsOpcode.READLINK:
      await handleReadlink(host, pid, req);
      return true;
    case VfsOpcode.CHMOD:
      await handleChmod(host, pid, req);
      return true;
    case VfsOpcode.SET_TIMES:
      await handleSetTimes(host, pid, req);
      return true;
    case VfsOpcode.READDIR:
      await handleReaddir(host, pid, req);
      return true;
    default:
      return false;
  }
}

async function handleTruncatePath(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const file = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openPath(req.payload, { access: "write" }, req.caller, cwd),
  );
  try {
    await file.truncate(req.arg0);
  } finally {
    await file.close();
  }
  host.finishOk(0n, 0);
}

async function handleMkdir(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const res = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload, req.caller, cwd),
  );
  try {
    await res.parentRoot.mkdir(res.leaf, { mode: Number(req.arg0) & 0o7777 });
  } finally {
    await res.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function handleUnlink(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const res = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload, req.caller, cwd),
  );
  try {
    if (res.trailingSlash) throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash on unlink");
    if (!(await res.parentRoot.unlink(res.leaf))) {
      throw new VfsErrnoError(Errno.ENOENT, "Entry does not exist");
    }
  } finally {
    await res.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function handleRmdir(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const res = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload, req.caller, cwd),
  );
  try {
    await res.parentRoot.rmdir(res.leaf);
  } finally {
    await res.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function withDualParentRoots(
  host: Phase2DispatchHost,
  pid: number,
  caller: CallerContext,
  fromBytes: Uint8Array,
  toBytes: Uint8Array,
  fn: (
    fromRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>>,
    toRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>>,
  ) => Promise<void>,
): Promise<void> {
  let fromRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>> | undefined;
  let toRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>> | undefined;
  let bodyErr: unknown;
  let hasBodyErr = false;
  try {
    await host.processTable.withCwdRef(pid, async (cwd) => {
      fromRes = await host.engine.openParentRootForPath(fromBytes, caller, cwd);
      toRes = await host.engine.openParentRootForPath(toBytes, caller, cwd);
    });
    if (fromRes!.mountId !== toRes!.mountId) {
      throw new VfsErrnoError(Errno.EXDEV, "Cross-mount");
    }
    await fn(fromRes!, toRes!);
  } catch (err) {
    hasBodyErr = true;
    bodyErr = err;
  }
  const closeResults = await Promise.allSettled([
    toRes ? toRes.parentRoot.close() : Promise.resolve(),
    fromRes ? fromRes.parentRoot.close() : Promise.resolve(),
  ]);
  if (hasBodyErr) throw bodyErr;
  const failedClose = closeResults.find((r) => r.status === "rejected");
  if (failedClose?.status === "rejected") throw failedClose.reason;
}

async function handleRename(
  host: Phase2DispatchHost,
  pid: number,
  req: PathOpRequest,
): Promise<void> {
  const split = req.payload.byteLength - req.auxLen;
  await withDualParentRoots(
    host,
    pid,
    req.caller,
    req.payload.subarray(0, split),
    req.payload.subarray(split),
    async (fromRes, toRes) => {
      await validateRenameTrailingSlash(fromRes, toRes);
      await toRes.parentRoot.renameFrom(fromRes.parentRoot, fromRes.leaf, toRes.leaf, {
        noReplace: (req.flags & RenameFlagBit.NOREPLACE) !== 0,
        exchange: (req.flags & RenameFlagBit.EXCHANGE) !== 0,
      });
    },
  );
  host.finishOk(0n, 0);
}

async function handleLink(
  host: Phase2DispatchHost,
  pid: number,
  req: PathOpRequest,
): Promise<void> {
  const split = req.payload.byteLength - req.auxLen;
  await withDualParentRoots(
    host,
    pid,
    req.caller,
    req.payload.subarray(0, split),
    req.payload.subarray(split),
    async (srcRes, dstRes) => {
      if (srcRes.trailingSlash || dstRes.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Link path cannot end with slash");
      }
      await dstRes.parentRoot.linkFrom(srcRes.parentRoot, srcRes.leaf, dstRes.leaf);
    },
  );
  host.finishOk(0n, 0);
}

async function handleSymlink(
  host: Phase2DispatchHost,
  pid: number,
  req: PathOpRequest,
): Promise<void> {
  const split = req.payload.byteLength - req.auxLen;
  const dstRes = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload.subarray(split), req.caller, cwd),
  );
  try {
    if (dstRes.trailingSlash) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot end with slash");
    }
    await dstRes.parentRoot.symlink(req.payload.subarray(0, split), dstRes.leaf);
  } finally {
    await dstRes.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function handleReadlink(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const target = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.readlinkPath(req.payload, req.caller, cwd),
  );
  if (target.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ERANGE, "Symlink target exceeds lane payload");
  }
  if (!host.canAdmit()) return;
  host.getPayloadView().set(target, 0);
  host.finishOk(BigInt(target.byteLength), target.byteLength);
}

async function handleChmod(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const res = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload, req.caller, cwd),
  );
  try {
    await res.parentRoot.chmod(res.leaf, Number(req.arg0) & 0o7777);
  } finally {
    await res.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function handleSetTimes(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const res = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openParentRootForPath(req.payload, req.caller, cwd),
  );
  try {
    await res.parentRoot.setTimes(
      res.leaf,
      { atimeNs: req.arg0, mtimeNs: req.arg1 },
      { follow: (req.flags & StatFlagBit.FOLLOW) !== 0 },
    );
  } finally {
    await res.parentRoot.close();
  }
  host.finishOk(0n, 0);
}

async function handleReaddir(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const root = await host.processTable.withCwdRef(pid, (cwd) =>
    host.engine.openRoot(req.payload, {}, req.caller, cwd),
  );
  try {
    const limit = Math.max(1, Math.min(256, Number(req.arg0) || 128));
    const all: DirectoryEntry[] = [];
    for await (const page of root.readdir(".", { pageEntries: limit })) {
      const room = limit - all.length;
      if (room <= 0) break;
      all.push(...(page.length > room ? page.slice(0, room) : page));
      if (all.length >= limit) break;
    }
    if (!host.canAdmit()) return;
    host.finishOk(BigInt(all.length), encodeDirectoryEntries(all, host.getPayloadView()));
  } finally {
    await root.close();
  }
}
