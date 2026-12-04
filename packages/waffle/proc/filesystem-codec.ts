import { OpenDescription, type Descriptor, type Resource } from "../core/descriptors.js";
import { requireBootstrapClaim } from "../core/control/bootstrap-claim.ts";
import { shareDirectoryOfd, shareFileResource } from "../core/open-file.js";
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js";
import {
  WeakMapConstructor,
  isInstance,
  isSharedArrayBuffer,
  weakMapHas,
  weakMapSet,
} from "./intrinsics.ts";
import type { WorkerDescriptorCodec } from "./worker-client.js";

export interface FilesystemDescriptorToken {
  readonly kind: "filesystem";
  readonly resource: "file" | "directory";
  readonly transferId: bigint;
  readonly targetOwner: number;
  readonly offset?: SharedArrayBuffer;
  readonly ofd?: SharedArrayBuffer;
}

/**
 * Exec: the source's own kernel fd, cloned by the page into the successor's table before the
 * successor sees it. The page rewrites `kernelFd` to the clone; nothing travels as a token.
 */
export interface FilesystemKernelFdToken {
  readonly kind: "filesystem";
  readonly resource: "file" | "directory";
  readonly kernelFd: number;
  readonly offset?: SharedArrayBuffer;
  readonly ofd?: SharedArrayBuffer;
}

export function isFilesystemKernelFdToken(token: unknown): token is FilesystemKernelFdToken {
  return (
    typeof token === "object" &&
    token !== null &&
    "kind" in token &&
    token.kind === "filesystem" &&
    "resource" in token &&
    (token.resource === "file" || token.resource === "directory") &&
    "kernelFd" in token &&
    Number.isSafeInteger(token.kernelFd) &&
    (token.kernelFd as number) >= 0
  );
}

/** Page-side resources whose handle is the process's own kernel fd rather than a transfer id. */
const kernelFdResources = new WeakMapConstructor<Resource, true>();

export function isKernelFdResource(resource: Resource): boolean {
  return weakMapHas(kernelFdResources, resource);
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
 * Cross-process descriptor codec. With a `target` identity (spawn) a guest exports VFS kernel
 * transfer tokens (`EXPORT_FD`/`IMPORT_FD`/`DISCARD_FD`); without one (exec) it describes its
 * own kernel fds, which the page clones into the successor before the successor imports them.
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
    // The page reaps a cloned kernel fd with the successor's kernel record.
    if (isFilesystemKernelFdToken(token)) return;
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

  /** A cloned kernel fd: the page keeps the fd itself; a guest adopts it into its client. */
  const importKernelFd = (token: FilesystemKernelFdToken): OpenDescription => {
    if (!identity) throw new TypeError("filesystem import requires a process identity");
    if (!client) {
      const resource = importedResource(token, identity, token.kernelFd);
      weakMapSet(kernelFdResources, resource, true);
      return new OpenDescription(resource);
    }
    const handle = client.adoptKernelFd(token.kernelFd, token.resource);
    return new OpenDescription(importedResource(token, identity, handle), () => {
      client.release(handle);
    });
  };

  return {
    export(descriptor: Descriptor): FilesystemDescriptorToken | FilesystemKernelFdToken {
      const resource = descriptor.resource;
      if (resource.kind !== "file" && resource.kind !== "directory") {
        throw new TypeError("not a filesystem descriptor");
      }
      if (!client) throw new TypeError("filesystem export requires a client");
      const offset =
        resource.kind === "file" ? shareFileResource(resource, client.connection) : undefined;
      const dirOfd =
        resource.kind === "directory" ? shareDirectoryOfd(resource, client.connection) : undefined;
      const cells = { ...(offset ? { offset } : {}), ...(dirOfd ? { ofd: dirOfd } : {}) };
      if (!target) {
        const kernelFd = client.kernelFd(resource.handle);
        return { kind: "filesystem", resource: resource.kind, kernelFd, ...cells };
      }
      const transferId = client.exportHandle(resource.handle);
      return {
        kind: "filesystem",
        resource: resource.kind,
        transferId,
        targetOwner: target.owner,
        ...cells,
      };
    },
    import(token: unknown): OpenDescription {
      if (!client) requireBootstrapClaim(identity);
      if (isFilesystemKernelFdToken(token)) return importKernelFd(token);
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
  token: FilesystemDescriptorToken | FilesystemKernelFdToken,
  identity: VfsIdentity,
  handle: number,
): Resource {
  if (token.resource === "file") {
    if (!isSharedArrayBuffer(token.offset)) throw new TypeError("file offset is missing");
    const resource: Resource = { kind: "file", handle, offset: 0, append: false };
    shareFileResource(resource, identity, token.offset);
    return resource;
  }
  if (token.resource !== "directory") throw new TypeError("filesystem resource kind is unknown");
  const resource: Resource = { kind: "directory", handle };
  if (isSharedArrayBuffer(token.ofd)) shareDirectoryOfd(resource, identity, token.ofd);
  return resource;
}
