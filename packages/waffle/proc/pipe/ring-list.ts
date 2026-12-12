import { RING_UNOWNED } from "./control.js"
import type { Ring } from "./ring.js"

// A ring carries private pipe state. Traverse by index so a guest's array hooks never see it.
export function ringSome(rings: readonly Ring[], predicate: (ring: Ring) => boolean): boolean {
  for (let index = 0; index < rings.length; index++) if (predicate(rings[index]!)) return true
  return false
}
export function availableBytes(rings: readonly Ring[]): number {
  let total = 0
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    if (ring.owner !== RING_UNOWNED) total += ring.available
  }
  return total
}
export function ringReduce(
  rings: readonly Ring[],
  initial: number,
  reducer: (total: number, ring: Ring) => number,
): number {
  let total = initial
  for (let index = 0; index < rings.length; index++) total = reducer(total, rings[index]!)
  return total
}
export function ringFind(
  rings: readonly Ring[],
  predicate: (ring: Ring) => boolean,
): Ring | undefined {
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    if (predicate(ring)) return ring
  }
  return undefined
}
export function ringForEach(rings: readonly Ring[], callback: (ring: Ring) => void): void {
  for (let index = 0; index < rings.length; index++) callback(rings[index]!)
}
