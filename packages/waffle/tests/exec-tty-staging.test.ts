import { expect, test } from "bun:test"
import { ExecStaging } from "../browser/process-broker/exec-staging.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import { createWorkerProcessTransport, type WorkerProcessTransport } from "../proc/worker-client.js"
import {
  createWorkerPipeCodec,
  isWorkerTtyDescriptorToken,
  WorkerPipeBroker,
} from "../proc/worker-pipes.js"
import { RelayLaneOp } from "./fixtures/relay-lane-ops.js"
import { eventually, LANES_ROOT, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

async function exerciseTransfer(lanes: TtyLanes) {
  // Leave only the two terminals as page streams in this exact table.
  for (const fd of [0, 1, 2]) expect(lanes.a.call("fd_close", fd)).toBe(0)
  const { master, slave, slot, masterId, slaveId } = lanes.openPty()
  const source = createWorkerProcessTransport({ pid: lanes.pid, capacity: 4 })
  source.data = { filesystem: lanes.identity }
  const target: WorkerProcessTransport = {
    ...source,
    generation: source.generation + 1,
    exactDescriptors: true,
    bindings: [],
    resources: [],
  }
  const codec = createWorkerPipeCodec()
  const described = [master, slave].map((fd, reference) => {
    const descriptor = lanes.a.wasi.descriptors.get(fd)!
    target.bindings.push({
      fd,
      reference,
      rightsBase: descriptor.rightsBase,
      rightsInheriting: descriptor.rightsInheriting,
    })
    return codec.export(descriptor, lanes.pid)
  })
  const retained = new Map<number, number>()
  const released: number[] = []
  const pipes = new WorkerPipeBroker()
  const staging = new ExecStaging(
    lanes.sharedFs,
    pipes,
    { discard: () => codec },
    {
      async retainTransfer(_source, endpointId) {
        const endpoint = lanes.tty.describe(endpointId)
        const transferId = await lanes.retainForExec(endpointId)
        if (transferId === undefined) throw new Error("owner refused terminal transfer")
        retained.set(endpointId, transferId)
        return { ...endpoint, transferId }
      },
      releaseTransfer(transferId) {
        released.push(transferId)
        lanes.owner.send({
          type: OwnerControlType.TTY_RELEASE_TRANSFER,
          root: LANES_ROOT,
          transferId,
        })
      },
    },
  )
  try {
    const reservation = await staging.reserve(target, source, described, () => true)
    const alias = await lanes.b.run<{ fd: number }>(RelayLaneOp.DUP, slave)
    expect(await lanes.b.run(RelayLaneOp.CLOSE, master)).toMatchObject({ errno: 0 })
    await eventually(() => lanes.releasedTerminals.length, 1)
    await lanes.owner.settled()
    // Closing the old slot alone cannot hang up the slave while staging owns a transfer.
    expect(lanes.terminals.readSlot(slot).slave.hangup).toBe(false)
    await reservation.populate()
    await lanes.owner.settled()
    expect(released).toEqual([retained.get(masterId)!])
    expect(lanes.terminals.readSlot(slot).slave.hangup).toBe(true)
    const bindings = target.bindings.filter(({ fd }) => fd === slave || fd === alias.fd)
    expect(bindings).toHaveLength(2)
    expect(bindings[0]!.reference).toBe(bindings[1]!.reference)
    const surviving = target.resources[bindings[0]!.reference]
    if (!isWorkerTtyDescriptorToken(surviving)) throw new Error("lost surviving slave")
    expect(surviving.transferId).toBe(retained.get(slaveId))
    await lanes.endEpoch()
    const successor = await lanes.admitSuccessor([surviving.transferId!])
    expect(successor.tty.describe(slaveId).endpointId).toBe(slaveId)
    successor.tty.close(slaveId)
    await staging.discard(target)
    expect(released).toEqual([retained.get(masterId)!, retained.get(slaveId)!])
    await lanes.owner.settled()
    expect(lanes.terminals.readSlot(slot).live).toBe(false)
  } finally {
    await staging.discard(target)
    pipes.dispose()
  }
}

test(
  "exact exec releases a dropped PTY transfer at populate and carries both surviving aliases",
  () => withTtyLanes(exerciseTransfer),
  TEST_CAP_MS,
)
