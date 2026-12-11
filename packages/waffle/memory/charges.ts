import type { MemoryDeclaration } from "./declarations.js"
import type { ReservedBytes, SharedMemoryPlatform, WasmPages } from "./platform.js"
import type { ChargeState, SharedGuestMemoryShape } from "./shared-guest.js"

// One ledger charge: the shape of the backing it reserves, the holder that records it, and how
// many bytes the declared platform counts for that shape. Safari reserves a growable buffer's
// whole `maxByteLength` and a shared memory's whole maximum, so a shape counts at its declared
// maximum, never at its current length or initial pages.

export const PAGE_BYTES = 65_536
/** The most pages a wasm32 memory can have: its 32-bit index type addresses 65536 pages. */
export const WASM32_MAX_PAGES = 65_536
export type BufferShape =
  | { readonly kind: "fixed-buffer"; readonly length: ReservedBytes }
  | { readonly kind: "growable-buffer"; readonly initial: number; readonly maximum: ReservedBytes }
export type GroupMemoryShape =
  | { readonly kind: "growable"; readonly maximumPages: WasmPages }
  | { readonly kind: "fixed"; readonly pages: WasmPages }
export type AllocationShape = BufferShape | GroupMemoryShape | SharedGuestMemoryShape
/** Admission for backing that does not exist yet. It is not a native reservation: nothing is
 * constructed for it, and it reports no grown bytes. */
type CapacityPromiseShape = {
  readonly kind: "capacity-promise"
  readonly bytes: ReservedBytes
}
export type ReservationShape =
  | SharedGuestMemoryShape
  | BufferShape
  | GroupMemoryShape
  | CapacityPromiseShape
  | { readonly kind: "guest"; readonly memories: readonly MemoryDeclaration[] }
export type RuntimeBufferLabel =
  | "filesystem-root"
  | "filesystem-slot-table"
  | "filesystem-cell"
  | "owner-states"
  | "workspace-publication"
  | "pipe-registry"
  | "control"
export type HolderLabel =
  | RuntimeBufferLabel
  | "filesystem-segment"
  | "memory-group"
  | "guest-memory"
  | "headroom"
  | "guest-control"
export interface Holder {
  readonly id: number
  readonly runtime: symbol
  readonly label: HolderLabel
  readonly shape: ReservationShape
  scope: "runtime" | "pooled" | "worker" | "ticket" | "shared-guest"
  readonly declaredBytes: number
  readonly chargedBytes: number
  readonly value?: WeakRef<SharedArrayBuffer>
  readonly memory?: WeakRef<WebAssembly.Memory>
  receipts: number
  state: ChargeState
  exposed: boolean
  deferred: boolean
  unproven: boolean
}
export function shapeBytes(shape: AllocationShape): number {
  if (shape.kind === "fixed-buffer") return shape.length
  if (shape.kind === "growable-buffer") return shape.maximum
  if (shape.kind === "shared-guest") return shape.actualMaximumPages * PAGE_BYTES
  return (shape.kind === "fixed" ? shape.pages : shape.maximumPages) * PAGE_BYTES
}
export function chargeBytes(platform: SharedMemoryPlatform, shape: AllocationShape): number {
  if (platform.kind === "unbounded" || shape.kind === "growable-buffer") return shapeBytes(shape)
  const counts =
    shape.kind === "fixed-buffer" ? platform.counts.fixedBuffer : platform.counts.sharedMemory
  return counts ? shapeBytes(shape) : 0
}
