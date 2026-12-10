import type { RuntimeNetwork } from "../browser/net/runtime.js";
import type { SharedFilesystem } from "../browser/shared-fs.js";
import { bytes, type RuntimeReservations } from "../memory/reservations.js";
import { SyntheticDirectory, SyntheticFile, syntheticFileText } from "../core/synthetic-files.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";

/** The most of a physical `/etc/hosts` one lookup reads; a larger file fails it (`EAI_SYSTEM`). */
const HOSTS_READ_LIMIT = 1 << 20;
const HOSTS_PATH = `${SyntheticDirectory.PATH}/${SyntheticFile.HOSTS}`;

/**
 * The runtime root's `/etc/hosts` as a guest open reads it: a physical entry wins as a whole, and
 * one musl cannot read (a directory, a dangling link, `/etc` not a directory, no permission) has
 * no lines. Otherwise the synthetic file.
 */
async function rootHosts(filesystem: SharedFilesystem, signal: AbortSignal): Promise<Uint8Array> {
  try {
    const file = await filesystem.readFile(HOSTS_PATH, { maxBytes: HOSTS_READ_LIMIT, signal });
    if (file !== undefined) return file;
    if (await filesystem.stat(HOSTS_PATH, { follow: false })) return new Uint8Array();
  } catch (error) {
    const unreadable =
      isVfsErrnoError(error) && (error.errno === Errno.ENOTDIR || error.errno === Errno.EACCES);
    if (!unreadable) throw error;
    return new Uint8Array();
  }
  return new TextEncoder().encode(
    syntheticFileText(SyntheticFile.HOSTS, filesystem.machineId) ?? "",
  );
}

type RuntimeNetworkOwner = Awaited<
  ReturnType<(typeof import("../browser/net/runtime.js"))["createRuntimeNetwork"]>
>;

/** The runtime's lazily loaded network owner. Loading it never activates processes. */
export interface RuntimeNetworkSlot {
  activate(): Promise<RuntimeNetwork>;
  /** The live owner, once activation has published it. */
  readonly current: RuntimeNetworkOwner | undefined;
  /** Await any activation in flight and dispose its owner. Resolves true while socket cleanup
   * is retained and still needs the filesystem. Returns undefined, scheduling nothing, when the
   * network was never activated. */
  retire(attempt: (operation: () => unknown) => Promise<void>): Promise<boolean> | undefined;
}

export function createNetworkSlot({
  filesystem,
  reservations,
  isDisposed,
  assertLive,
}: {
  readonly filesystem: SharedFilesystem;
  readonly reservations: RuntimeReservations;
  readonly isDisposed: () => boolean;
  readonly assertLive: () => void;
}): RuntimeNetworkSlot {
  let ownedNetwork: Promise<RuntimeNetworkOwner | undefined> | undefined;
  let networkOwner: RuntimeNetworkOwner | undefined;
  let networkActivation: Promise<RuntimeNetwork> | undefined;
  return {
    activate() {
      if (isDisposed()) return Promise.reject(new Error("Runtime is disposed"));
      if (networkActivation) return networkActivation;
      const canceled = new Error("Runtime is disposed");
      const checkNetworkOwner = () => {
        if (isDisposed()) throw canceled;
      };
      const socketBridge = filesystem.socketKernelBridge();
      const pending = import("../browser/net/runtime.js")
        .then(({ createRuntimeNetwork }) =>
          isDisposed()
            ? undefined
            : createRuntimeNetwork(
                checkNetworkOwner,
                (guest, directory) => filesystem.attachSocketScope(guest, directory),
                {
                  fs: socketBridge,
                  allocatePinTable: (length) =>
                    reservations.buffer("control", {
                      kind: "fixed-buffer",
                      length: bytes(length),
                    }),
                  releasePinTable: (buffer) => reservations.release("control", buffer),
                  readHosts: (signal) => rootHosts(filesystem, signal),
                },
              ),
        )
        .then((owner) => {
          if (!owner) return undefined;
          if (isDisposed()) {
            void owner.dispose().catch(() => {});
            return undefined;
          }
          const unsubClosed = socketBridge.onSocketLastFdClosed((endpointId) => {
            if (!isDisposed()) owner.sockets.onLastFdClosed(endpointId);
          });
          const unsubRef = socketBridge.onSocketLastRefDrop((endpointId) => {
            if (!isDisposed()) owner.sockets.onLastRef(endpointId);
          });
          return {
            ...owner,
            async dispose(): Promise<void> {
              unsubClosed();
              unsubRef();
              await owner.dispose();
            },
          };
        })
        .catch((error: unknown) => {
          if (error !== canceled) throw error;
          return undefined;
        });
      ownedNetwork = pending;
      networkActivation = pending.then((owner) => {
        assertLive();
        if (!owner) throw new Error("Runtime is disposed");
        networkOwner = owner;
        return owner.network;
      });
      return networkActivation;
    },
    get current() {
      return networkOwner;
    },
    retire(attempt) {
      const owned = ownedNetwork;
      if (!owned) return undefined;
      return retireOwner(owned, attempt);
    },
  };
}

async function retireOwner(
  owned: Promise<RuntimeNetworkOwner | undefined>,
  attempt: (operation: () => unknown) => Promise<void>,
): Promise<boolean> {
  let network: RuntimeNetworkOwner | undefined;
  await attempt(async () => (network = await owned));
  if (network) await attempt(() => network?.dispose());
  return network?.retained() ?? false;
}
