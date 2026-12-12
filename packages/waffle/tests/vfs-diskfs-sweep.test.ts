import { expect, test } from "bun:test"
import type { FreeIntervalRecord } from "../vfs/diskfs/codec.js"
import { MAX_EXTENT_ID } from "../vfs/diskfs/format.js"
import { BLOCKS_PER_EXTENT, PagedMarkSet, packPbn } from "../vfs/diskfs/index.js"
import { VfsErrnoError } from "../vfs/index.js"

const EXTENT = MAX_EXTENT_ID

function address(block: number): bigint {
  return packPbn({ extent: EXTENT, block })
}

test("the sweep joins gaps across words and stops at the first block outside the sweep", () => {
  const live = new PagedMarkSet()
  const excluded = new PagedMarkSet()
  const blocks = Array.from({ length: BLOCKS_PER_EXTENT }, (_, block) => block)
  const reachable = blocks.filter((block) => block < 64 || block === 95 || block % 173 === 0)
  const protectedBlocks = blocks.filter(
    (block) => block === 96 || block % 131 === 0 || block === 2047,
  )
  for (const block of reachable) {
    expect(live.mark(address(block))).toBe(true)
    expect(live.mark(address(block))).toBe(false)
  }
  for (const block of protectedBlocks) excluded.mark(address(block))

  // Derive the expected runs from individual block numbers, independently of the bitmap layout.
  const occupied = new Set(reachable.concat(protectedBlocks))
  const pattern = blocks.map((block) => (occupied.has(block) ? "x" : ".")).join("")
  for (const limit of [0, 1, 31, 32, 33, 63, 64, 65, 95, 96, 97, 130, 159, 160, 161, 2047, 2048]) {
    const out: FreeIntervalRecord[] = []
    live.collectUnreachableIntervals(EXTENT, limit, excluded, out)
    const runs = pattern.slice(0, limit).matchAll(/\.+/gu)
    expect(out).toEqual(
      Array.from(runs, (run) => ({
        startPbn: address(run.index),
        blockCount: BigInt(run[0].length),
      })),
    )
    const marked = reachable.filter((block) => block < limit)
    expect(live.extentStats(EXTENT, limit)).toEqual({
      liveBlocks: marked.length,
      highestLiveBlock: marked.at(-1) ?? -1,
    })
  }
})

test("missing bitmap pages are empty and sweeping appends across extents without allocating pages", () => {
  const live = new PagedMarkSet()
  const excluded = new PagedMarkSet()
  const out: FreeIntervalRecord[] = []
  live.mark(packPbn({ extent: 0, block: 31 }))
  excluded.mark(packPbn({ extent: 1, block: 32 }))
  for (const extent of [0, 1, 2]) live.collectUnreachableIntervals(extent, 33, excluded, out)
  expect(out).toEqual([
    { startPbn: 0n, blockCount: 31n },
    { startPbn: 32n, blockCount: 1n },
    { startPbn: 2048n, blockCount: 32n },
    { startPbn: 4096n, blockCount: 33n },
  ])
  expect(live.byteLength).toBe(256)
  expect(excluded.byteLength).toBe(256)
})

test("an oversized sweep cannot emit a free interval into the next extent", () => {
  const marks = new PagedMarkSet()
  const out: FreeIntervalRecord[] = []
  expect(() =>
    marks.collectUnreachableIntervals(0, BLOCKS_PER_EXTENT + 1, new PagedMarkSet(), out),
  ).toThrow(VfsErrnoError)
  expect(out).toEqual([])
})
