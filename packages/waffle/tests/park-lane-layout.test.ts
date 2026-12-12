import { expect, test } from "bun:test"
import {
  PARK_LANE_BYTES,
  ParkLaneWord,
  parkLaneStopAck,
  parkLaneUserTicks,
  parkLaneWaitCells,
  readWaitRegistration,
  WAIT_REGISTRATION_WORDS,
  WaitCell,
} from "../core/control/park-lane.ts"

// Every party to an image's park lane reads its own cells at fixed offsets: a cell that shares a
// word with another field reads that field's writes, so the fields must never overlap.

/** How many words each park-lane field spans from its `ParkLaneWord` offset. */
const FIELD_WORDS: Record<keyof typeof ParkLaneWord, number> = {
  PARK: 1,
  PERMIT: 1,
  WAIT: WAIT_REGISTRATION_WORDS,
  STOP_ACK: 1,
  USER_TICKS: 1,
  ACTIVITY: 1,
  SECONDARY_TASK: 1,
}

test("every park-lane field has words of its own, inside the lane", () => {
  const laneWords = PARK_LANE_BYTES / Int32Array.BYTES_PER_ELEMENT
  const owners: string[] = []
  for (const [field, start] of Object.entries(ParkLaneWord)) {
    const words = FIELD_WORDS[field as keyof typeof ParkLaneWord]
    expect(start + words).toBeLessThanOrEqual(laneWords)
    for (let word = start; word < start + words; word++) {
      expect(owners[word]).toBeUndefined()
      owners[word] = field
    }
  }
})

test("a wait registration and a stop ack in one lane read back unchanged", () => {
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const cells = parkLaneWaitCells(lane)
  const generation = 7
  const address = 4096
  const width = 8
  const token = 11
  Atomics.store(cells, WaitCell.Address, address)
  Atomics.store(cells, WaitCell.Width, width)
  Atomics.store(cells, WaitCell.Generation, generation)
  Atomics.store(parkLaneStopAck(lane), 0, token)
  Atomics.store(parkLaneUserTicks(lane), 0, 17)
  expect(Atomics.load(parkLaneUserTicks(lane), 0)).toBe(17)
  expect(readWaitRegistration(cells)).toEqual({ generation, address, width })
  expect(Atomics.load(parkLaneStopAck(lane), 0)).toBe(token)
})
