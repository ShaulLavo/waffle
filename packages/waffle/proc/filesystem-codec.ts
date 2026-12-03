import { OpenDescription, type Descriptor, type Resource } from "../core/descriptors.js";
import { shareDirectoryOfd, shareFileResource } from "../core/open-file.js";
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { isInstance, isSharedArrayBuffer } from "./intrinsics.ts";
import type { WorkerDescriptorCodec } from "./worker-client.js";

export interface FilesystemDescriptorToken {
  readonly kind: "filesystem";
  readonly resource: "file" | "directory";
  readonly transferId: bigint;
  readonly targetOwner: number;
  readonly offset?: SharedArrayBuffer;
  readonly ofd?: SharedArrayBuffer;
}

export function isFilesystemDescriptorToken(token: unknown): token is FilesystemDescriptorToken {
  return (
    typeof token === "object" &&
    token !== null &&
    "kind" in token &&
    token.kind === "filesystem" &&
    "transferId" in token &&
    typeof (token as { transferId: unknown }).transferId === "bigint"
  );
}

/**
 * Cross-process descriptor codec backed by VFS kernel FD transfer tokens (`EXPORT_FD`/`IMPORT_FD`/`DISCARD_FD`).
 * Guest workers pass their `VfsRuntimeClient`; page-side controllers pass a `VfsIdentity` plus
 * an optional `discardTransfer` callback so aborted/unconsumed tokens never leak kernel OFDs.
 */
export function createFilesystemDescriptorCodec(
  filesystem: VfsRuntimeClient | VfsIdentity | undefined,
  target?: VfsIdentity,
  discardTransfer?: (transferId: bigint) => void,
): WorkerDescriptorCodec {
  const client = isInstance(filesystem, VfsRuntimeClient) ? filesystem : undefined;
  const identity = client?.connection ?? (filesystem as VfsIdentity | undefined);
  const consumed = new Set<bigint>();

  const discard = (token: unknown) => {
    if (!isFilesystemDescriptorToken(token)) {
      throw new TypeError("not a filesystem descriptor token");
    }
    if (consumed.has(token.transferId)) return;
    consumed.add(token.transferId);
    if (client) {
      try {
        client.discardHandle(token.transferId);
      } catch {
        // Lane already closed; kernel cleans up on exit
      }
      return;
    }
    discardTransfer?.(token.transferId);
  };

  return {
    export(descriptor: Descriptor): FilesystemDescriptorToken {
      const resource = descriptor.resource;
      if (resource.kind !== "file" && resource.kind !== "directory") {
        throw new TypeError("not a filesystem descriptor");
      }
      if (!client || !target) {
        throw new TypeError("filesystem export requires a client and child identity");
      }
      const offset =
        resource.kind === "file" ? shareFileResource(resource, client.connection) : undefined;
      const dirOfd =
        resource.kind === "directory" ? shareDirectoryOfd(resource, client.connection) : undefined;
      const transferId = client.exportHandle(resource.handle);
      return {
        kind: "filesystem",
        resource: resource.kind,
        transferId,
        targetOwner: target.owner,
        ...(offset ? { offset } : {}),
        ...(dirOfd ? { ofd: dirOfd } : {}),
      };
    },
    import(token: unknown): OpenDescription {
      if (!isFilesystemDescriptorToken(token)) {
        throw new TypeError("not a filesystem descriptor token");
      }
      if (!identity) throw new TypeError("filesystem import requires a process identity");
      if (token.targetOwner !== identity.owner) {
        throw new TypeError("filesystem descriptor belongs to another process");
      }
      if (client) {
        consumed.add(token.transferId);
        const handle = client.importHandle(token.transferId, token.resource);
        return new OpenDescription(importedResource(token, identity, handle), () => {
          client.release(handle);
        });
      }
      // Page-side command host (no synchronous VfsRuntimeClient): keep transferId as handle until CommandStdio imports it
      const handle = Number(token.transferId);
      return new OpenDescription(importedResource(token, identity, handle), () => discard(token));
    },
    discard,
  };
}

/** Rebuild an imported descriptor's resource around `handle`, sharing its offset or OFD state. */
function importedResource(
  token: FilesystemDescriptorToken,
  identity: VfsIdentity,
  handle: number,
): Resource {
  if (token.resource === "file") {
    if (!isSharedArrayBuffer(token.offset)) throw new TypeError("file offset is missing");
    const resource: Resource = { kind: "file", handle, offset: 0, append: false };
    shareFileResource(resource, identity, token.offset);
    return resource;
  }
  const resource: Resource = { kind: "directory", handle };
  if (isSharedArrayBuffer(token.ofd)) shareDirectoryOfd(resource, identity, token.ofd);
  return resource;
}
