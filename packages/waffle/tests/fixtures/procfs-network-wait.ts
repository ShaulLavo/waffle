import { NetHost } from "../../browser/net/host.js"
import { NetRequestType } from "../../browser/net/protocol.js"
import { RingReader } from "../../browser/net/ring.js"
import { startWorkerClock } from "../../browser/worker/job-stop.js"
import { OWNER_DOORBELL_BYTES } from "../../core/control/cells.js"

interface Request {
  laneId: number
  lane: SharedArrayBuffer
  ring: SharedArrayBuffer
  time: Int32Array
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const { laneId, lane, ring, time } = data
  const host = new NetHost(
    ring,
    (message) => {
      if (message.type === NetRequestType.TCP_CONNECT) self.postMessage(message.reply)
    },
    undefined,
    { shared: true },
  )
  const finish = startWorkerClock(
    lane,
    laneId,
    new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
    undefined,
    () => Atomics.load(time, 0),
  )
  try {
    host.connect("127.0.0.1", 8501)
    // Run without a park or a tick report until the test releases this phase.
    while (Atomics.load(time, 1) === 0) continue
    const reader = new RingReader(ring)
    reader.wait(reader.generation(), -1)
  } finally {
    finish()
    host.dispose()
  }
}
