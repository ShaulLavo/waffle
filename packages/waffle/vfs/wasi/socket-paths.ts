import type { PathStat } from "../types.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { encodePathBytes } from "../../core/path-bytes.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { VfsOpcode } from "../transport/lane-layout.js";
import { posixToWasiErrno } from "./errno-map.js";

// The kernel requests behind Unix socket paths: binding a name, connecting to one, and removing a
// bound name. Errors come back as WASI errnos.

/** The stat of a socket node `BIND_SOCKET_AT` just created as inode `ino`. */
function boundSocketStat(ino: bigint): PathStat {
  return {
    ino,
    dev: 0n,
    kind: NodeKinds.SOCKET,
    mode: 0o600,
    uid: 0,
    gid: 0,
    nlink: 1n,
    size: 0n,
    blocks: 0n,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    version: { file: "", entry: "", content: "", metadata: "" },
  };
}

/** Bind a socket node at `name` under directory `dirFd`. */
export function bindSocketAt(
  client: VfsGuestClient,
  dirFd: number,
  name: string,
): { readonly stat: PathStat } | { readonly error: number } {
  const reply = client.invokeSync(
    VfsOpcode.BIND_SOCKET_AT,
    0,
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(name),
  );
  if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) };
  return { stat: boundSocketStat(reply.res) };
}

/** Resolve the socket node `path` names under directory `dirFd` for a connect. */
export function connectSocketAt(
  client: VfsGuestClient,
  dirFd: number,
  path: string,
): { readonly ino: number } | { readonly error: number } {
  const reply = client.invokeSync(
    VfsOpcode.CONNECT_SOCKET_AT,
    0,
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(path),
  );
  if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) };
  return { ino: Number(reply.res) };
}

/** Remove the bound socket name `name` under directory `dirFd`. */
export function unlinkSocketAt(client: VfsGuestClient, dirFd: number, name: string): number {
  const reply = client.invokeSync(
    VfsOpcode.UNLINK_AT,
    0,
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(name),
  );
  return posixToWasiErrno(reply.errno);
}
