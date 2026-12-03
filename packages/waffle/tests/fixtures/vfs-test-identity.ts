import {
  allocateVfsIdentity,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  revokeVfsIdentity,
  type VfsConnection,
  type VfsIdentity,
} from "../../vfs/runtime-bridge.js";

export function createTestIdentity(parent?: VfsIdentity): VfsIdentity {
  if (parent) return createProcessVfsIdentity(parent);
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
    ownerStates: createOwnerStatesBuffer(),
  });
}

export function connectTestIdentity(identity: VfsIdentity): {
  readonly client: VfsConnection;
  readonly server: VfsConnection;
} {
  const channel = new MessageChannel();
  return {
    client: { ...identity, port: channel.port2 },
    server: { ...identity, port: channel.port1 },
  };
}

export function createTestConnection(parent?: VfsIdentity): {
  readonly client: VfsConnection;
  readonly server: VfsConnection;
} {
  return connectTestIdentity(createTestIdentity(parent));
}

export { revokeVfsIdentity };
