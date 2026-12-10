import type { RuntimeNetwork } from "../browser/net/runtime.js";
import type { SharedFilesystem } from "../browser/shared-fs.js";
import { bytes, type RuntimeReservations } from "../memory/reservations.js";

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
