import { WASM32_MAX_PAGES } from "../../memory/wasm-pages.js"
import { packedControl } from "../control.js"
import {
  atomicsCompareExchange,
  atomicsLoad,
  BigIntConstructor,
  NumberConstructor,
  numberIsInteger,
} from "../intrinsics.ts"
import { FIRST_IMAGE_GENERATION } from "../types.js"
import { directoryRow, PROCESS_KIND, PROCESS_MEMORY_PAGES, ProcessKindWord } from "./admission.js"
import type { DirectoryHandle } from "./state.js"

// The ordinary PID tag occupies the high half. The first image has field zero, as written
// by clearRowWords. The 17 page bits include 65536. Never wrap into an earlier image's tag.
const PAGE_BITS = 17n
const PAGE_MASK = (1n << PAGE_BITS) - 1n
const CLOSED = 0x7fff
const CLOSED_FIELD = BigIntConstructor(CLOSED) << PAGE_BITS
const IMAGE_MASK = ~PAGE_MASK

function imageTag(pid: number, generation: number): bigint {
  const image = generation - FIRST_IMAGE_GENERATION
  const field = image >= CLOSED ? CLOSED : image
  return packedControl(pid, 0) | (BigIntConstructor(field) << PAGE_BITS)
}

/** Decode a complete capture, including a full 4 GiB address space. */
export function readMemoryPages(word: bigint, pid: number): number | undefined {
  if (NumberConstructor(word >> 32n) !== pid) return undefined
  if ((word & CLOSED_FIELD) === CLOSED_FIELD) return 0
  const pages = NumberConstructor(word & PAGE_MASK)
  return pages <= WASM32_MAX_PAGES ? pages : undefined
}

/** The exec commit replaces the predecessor's tag and count together, before its context. */
export function commitMemoryImage(handle: DirectoryHandle, generation: number): void {
  const raw = directoryRow(handle.directory, handle.slot)
  const before = imageTag(handle.pid, generation)
  const next = imageTag(handle.pid, generation + 1)
  let observed = atomicsLoad(raw, PROCESS_MEMORY_PAGES)
  while ((observed & IMAGE_MASK) === before) {
    const previous = atomicsCompareExchange(raw, PROCESS_MEMORY_PAGES, observed, next)
    if (previous === observed) return
    observed = previous
  }
}

/**
 * The bootstrap supplies the identity. Never acquire a tag from the row. Typed thread rows
 * may have separate private memories and only participate in the page's diagnostic sampler.
 */
export function memoryPublisher(
  handle: DirectoryHandle & { readonly generation: number },
): ((pages: number) => void) | undefined {
  const { pid, generation } = handle
  if (
    !numberIsInteger(generation) ||
    generation < FIRST_IMAGE_GENERATION ||
    generation - FIRST_IMAGE_GENERATION >= CLOSED
  )
    return undefined
  const raw = directoryRow(handle.directory, handle.slot)
  if (atomicsLoad(raw, PROCESS_KIND) !== packedControl(pid, ProcessKindWord.LEADER))
    return undefined
  const tag = imageTag(pid, generation)
  let stale = false
  return (pages) => {
    if (stale || !numberIsInteger(pages) || pages < 0 || pages > WASM32_MAX_PAGES) return
    const next = tag | BigIntConstructor(pages)
    let observed = atomicsLoad(raw, PROCESS_MEMORY_PAGES)
    while ((observed & IMAGE_MASK) === tag) {
      if (observed >= next) return
      const previous = atomicsCompareExchange(raw, PROCESS_MEMORY_PAGES, observed, next)
      if (previous === observed) return
      observed = previous
    }
    stale = true
  }
}
