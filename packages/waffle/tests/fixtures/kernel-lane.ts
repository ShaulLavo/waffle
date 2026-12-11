import { Wasi } from "../../core/wasi.js"
import { installLibcProfile } from "../../core/wasi/libc-profile.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { guestFunction } from "./publication-wasm.js"

/** One started guest instance whose Wasi reaches the fs kernel over `connection`'s lane. */
export interface KernelLane {
  readonly fs: VfsRuntimeClient
  readonly wasi: Wasi
  readonly memory: WebAssembly.Memory
  call(name: string, ...args: (number | bigint)[]): number
  /** Call a `runtime_fs` import of the lane's libc-profile module (`KernelLaneOptions.profile`). */
  profileCall(name: string, ...args: (number | bigint)[]): number
  dispose(): void
}

/** How a lane joins its process. */
export interface KernelLaneOptions {
  /**
   * A second lane of a process whose first lane installed stdio and `/`: it installs nothing and
   * adopts the process's descriptors on first use.
   */
  readonly sibling?: boolean
  /** Take the launcher's inherited-fd snapshot before WASI records the root namespace.
   * A cache test can omit this to observe adoption on first use. */
  readonly snapshotInherited?: boolean
  /** A second module over the same memory, linked against the libc profile's `runtime_fs`. */
  readonly profile?: WebAssembly.Module
  /** The descriptor number the guest's host calls use, reserved in the kernel. */
  readonly hostCallFd?: number
  /** Runs after each request the lane publishes, with its opcode. */
  readonly onRequest?: (opcode: number) => void
  /** Runs once the lane claimed a reply's releases, before they run. */
  readonly onReleasesClaimed?: () => void
  /** Whether a signal is pending for the lane: a FIFO open parked in the kernel then ends EINTR. */
  readonly interruptPending?: () => boolean
}

/**
 * Instantiate and start `module` over a fresh Wasi on `connection`, with `/` preopened, or as a
 * sibling lane that adopts its process's descriptors.
 */
export function createKernelLane(
  connection: { readonly client: VfsConnection; dispose(): void },
  module: WebAssembly.Module,
  options: KernelLaneOptions = {},
): KernelLane {
  const fs = new VfsRuntimeClient(connection.client, undefined, {
    onRequest: options.onRequest,
    onReleasesClaimed: options.onReleasesClaimed,
  })
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: options.sibling ? {} : { "/": "/" },
    ...(options.sibling ? { stdio: { 0: null, 1: null, 2: null } } : {}),
    ...(options.hostCallFd === undefined ? {} : { hostCallFd: options.hostCallFd }),
    ...(options.interruptPending ? { interruptPending: options.interruptPending } : {}),
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  })
  if (options.profile) installLibcProfile(wasi)
  const instance = new WebAssembly.Instance(module, wasi.imports(module))
  const profile = options.profile
    ? new WebAssembly.Instance(options.profile, wasi.imports(options.profile))
    : undefined
  if (options.snapshotInherited) wasi.descriptors.inheritable()
  wasi.start(instance)
  return {
    fs,
    wasi,
    memory,
    call: (name, ...args) => guestFunction(instance, name)(...args),
    profileCall: (name, ...args) => {
      if (!profile) throw new Error("lane has no libc-profile module")
      return guestFunction(profile, name)(...args)
    },
    dispose() {
      try {
        wasi.descriptors.dispose()
      } finally {
        fs.dispose()
        connection.dispose()
      }
    },
  }
}
