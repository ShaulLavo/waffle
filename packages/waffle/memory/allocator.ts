import { objectHasOwn } from "../proc/intrinsics/core.ts"

const NativeSharedArrayBuffer = globalThis.SharedArrayBuffer

/** Grant allocators can admit two independent fixed controls with one charge. */
export const controlPair = Symbol("controlPair")
export type ControlPair = { first: SharedArrayBuffer; second: SharedArrayBuffer }
type ControlAllocator = ((length: number) => SharedArrayBuffer) & {
  readonly [controlPair]?: (first: number, second: number) => ControlPair
}

let realmAllocator: ControlAllocator | undefined
/** Realm-local trusted ownership; one page runtime or one guest bootstrap installs it. */
export function installSharedControlAllocator(allocate: ControlAllocator): () => void {
  const previous = realmAllocator
  realmAllocator = allocate
  return () => {
    if (realmAllocator === allocate) realmAllocator = previous
  }
}
function standaloneControl(length: number): SharedArrayBuffer {
  return new NativeSharedArrayBuffer(length)
}
export function allocateSharedControl(
  length: number,
  standalone: (length: number) => SharedArrayBuffer = standaloneControl,
): SharedArrayBuffer {
  return realmAllocator ? realmAllocator(length) : standalone(length)
}

/** The page allocator still charges each buffer through RuntimeReservations.buffer. */
export function allocateSharedControlPair(first: number, second: number): ControlPair {
  const installed = realmAllocator
  const pair =
    installed && objectHasOwn(installed, controlPair) ? installed[controlPair] : undefined
  if (pair) return pair(first, second)
  const allocate = installed ?? standaloneControl
  return { first: allocate(first), second: allocate(second) }
}
