import {
  OpenDescription,
  descriptorKernelFd,
  type Descriptor,
  type Resource,
} from "../core/descriptors.js";
import { requireBootstrapClaim } from "../core/control/bootstrap-claim.ts";
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { shareDirectoryOfd } from "../core/open-file.js";
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { isInstance, isSharedArrayBuffer } from "./intrinsics.ts";
import type { WorkerDescriptorCodec } from "./worker-client.js";

/**
 * A source's own kernel fd. Spawn's owner and exec's page clone it into the child's table and
 * rewrite `kernelFd` to the clone before the child sees it; nothing travels as a token.
 */
export interface FilesystemKernelFdToken {
  readonly kind: "filesystem";
  readonly resource: "file" | "directory";
  readonly kernelFd: number;
  readonly fdflags?: number;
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

/**
 * Cross-process descriptor codec. A guest describes its own kernel fds; the process owner
 * (spawn) or the page (exec) clones them into the child's table before the child imports them.
 * Guest workers pass their `VfsRuntimeClient`; page-side hosts pass the child's `VfsIdentity`
 * and keep the cloned kernel fd as the resource handle.
 */
export function createFilesystemDescriptorCodec(
  filesystem: VfsRuntimeClient | VfsIdentity | undefined,
): WorkerDescriptorCodec {
  const client = isInstance(filesystem, VfsRuntimeClient) ? filesystem : undefined;
  const identity = client?.connection ?? (filesystem as VfsIdentity | undefined);
  return {
    export(descriptor: Descriptor): FilesystemKernelFdToken {
      const resource = descriptor.resource;
      if (resource.kind !== "file" && resource.kind !== "directory") {
        throw new TypeError("not a filesystem descriptor");
      }
      if (!client) throw new TypeError("filesystem export requires a client");
      let fdflags: number | undefined;
      if (resource.kind === "file") {
        const live = client.getFileFlags(resource.handle);
        const base = resource.fdflags ?? 0;
        fdflags =
          live !== undefined
            ? (base & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
            : (base & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0);
      }
      const dirOfd =
        resource.kind === "directory" ? shareDirectoryOfd(resource, client.connection) : undefined;
      const kernelFd = descriptorKernelFd(descriptor) ?? client.kernelFd(resource.handle);
      return {
        kind: "filesystem",
        resource: resource.kind,
        kernelFd,
        ...(fdflags !== undefined ? { fdflags } : {}),
        ...(dirOfd ? { ofd: dirOfd } : {}),
      };
    },
    import(token: unknown): OpenDescription {
      if (!client) requireBootstrapClaim(identity);
      if (!isFilesystemKernelFdToken(token)) {
        throw new TypeError("not a filesystem descriptor token");
      }
      if (!identity) throw new TypeError("filesystem import requires a process identity");
      // The page keeps the cloned fd itself; a guest adopts it into its client.
      if (!client) return new OpenDescription(importedResource(token, identity, token.kernelFd));
      const handle = client.adoptKernelFd(token.kernelFd, token.resource);
      return new OpenDescription(importedResource(token, identity, handle), () => {
        client.release(handle);
      });
    },
    // The clone is reaped with the child's kernel record.
    discard(token: unknown) {
      if (!isFilesystemKernelFdToken(token))
        throw new TypeError("not a filesystem descriptor token");
    },
  };
}

/** Rebuild an imported descriptor's resource around `handle`, sharing its kernel OFD state. */
function importedResource(
  token: FilesystemKernelFdToken,
  identity: VfsIdentity,
  handle: number,
): Resource {
  if (token.resource === "file") {
    const fdflags = token.fdflags ?? 0;
    return { kind: "file", handle, append: (fdflags & 1) !== 0, fdflags };
  }
  if (token.resource !== "directory") throw new TypeError("filesystem resource kind is unknown");
  const resource: Resource = { kind: "directory", handle };
  if (isSharedArrayBuffer(token.ofd)) shareDirectoryOfd(resource, identity, token.ofd);
  return resource;
}
