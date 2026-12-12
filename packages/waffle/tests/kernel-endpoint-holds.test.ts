import { expect, test } from "bun:test"
import { HeldEndpointKind } from "../vfs/kernel/endpoint-holds.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import {
  PipeRingEventType,
  TerminalEventType,
  type KernelWorkerNotification,
} from "../vfs/worker/protocol.js"

const ENDPOINT = 7
const INSTALLER = 1

function terminalRetirement(unpinned: Promise<void>) {
  return {
    kind: HeldEndpointKind.TERMINAL,
    endpointId: ENDPOINT,
    installer: INSTALLER,
    holdId: 1n,
    unpinned,
  }
}

test("a retired terminal's hold goes to the page once nothing pins it", async () => {
  const events: KernelWorkerNotification[] = []
  const emit = () => (event: KernelWorkerNotification) => events.push(event)
  const holds = new KernelEndpointHolds(emit, () => true, new PageRequests(emit))
  const pin = Promise.withResolvers<void>()
  const release = holds.retire(terminalRetirement(pin.promise))
  expect(events).toEqual([])
  pin.resolve()
  await release
  expect(events).toEqual([
    { type: TerminalEventType.RELEASED, endpointId: ENDPOINT, installer: INSTALLER },
  ])
})

test("a terminal release that cannot happen reaches the page as a fault", async () => {
  const events: KernelWorkerNotification[] = []
  const emit = () => (event: KernelWorkerNotification) => events.push(event)
  const holds = new KernelEndpointHolds(emit, () => true, new PageRequests(emit))
  const failure = new Error("the pin never settled")
  await expect(holds.retire(terminalRetirement(Promise.reject(failure)))).rejects.toBe(failure)
  expect(events).toEqual([{ type: PipeRingEventType.FAULT, message: failure.message }])
})
