import { expect, test } from "bun:test"
import { WorkerImage, type WorkerImageOptions } from "../browser/process-broker/worker-image.js"
import type { RuntimeWorkerRequest } from "../browser/worker.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import {
  closeStopAdmission,
  initializeBootstrapClaim,
  releasesClaimed,
} from "../core/control/bootstrap-claim.ts"
import { EAGAIN, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import { PipeController, PipePublicationRegistry } from "../proc/pipes.js"
import { PipeDirection } from "../core/slot-kind.js"
import { Signal } from "../proc/types.js"
import { outcomeWord } from "../proc/outcome.js"
import type { LanePty } from "./fixtures/lane-pty.js"
import {
  openLane,
  RELEASE_GATE_BYTES,
  RelayLaneOp,
  ReleaseGate,
  type OpenResult,
  type PipeFds,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  PIPE_PID,
  readText,
  TEST_CAP_MS,
  withRelayLanes,
} from "./fixtures/relay-lanes.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

// Lane B claims the releases a close's reply hands it (`ReplyFlagBit.RELEASE_HERE`) and then runs
// them: a pipe end's ring reference, or a terminal's hold. A stop of B's image between the two
// would end the Worker with the releases claimed and never run, and the kernel no longer makes
// them. So the stop waits, bounded, for the lane to leave that section, and a lane whose image is
// already stopping leaves the releases to the kernel. Past the bound the stop reports the lost
// release, and still frees the image's memory once the Worker's exit is proven.

/** One endpoint lane B holds and then closes: its descriptor and how its release shows. */
interface HeldEnd {
  /** B's descriptor whose close is the process's last slot of the endpoint. */
  readonly fd: number
  /** Another descriptor of B's, whose close is B's next kernel request. */
  readonly other: number
  /** Whether the endpoint's hold went: the peer sees EOF, or the slave hung up. */
  released(): Promise<boolean>
  /** Whether the kernel made the release, rather than lane B. */
  byKernel(): boolean
}

interface HeldKind {
  readonly name: string
  open(lanes: TtyLanes): Promise<HeldEnd>
}

const PIPE_EOF = 0
/** How long a release the page or owner makes gets to show before the test fails. */
const RELEASE_CAP_MS = 10_000
/** A stop bound the claimed release outlasts. */
const SHORT_BOUND_MS = 20

const kinds: readonly HeldKind[] = [
  {
    name: "pipe ring",
    async open(lanes) {
      const controller = lanes.servedPipe()
      const reader = controller.retain(PIPE_PID, "read")
      const pipe = {
        read: controller.retain(PIPE_PID, "read").handle(),
        write: controller.retain(PIPE_PID, "write").handle(),
      }
      const fds = await lanes.b.run<PipeFds>(RelayLaneOp.PIPE, 0, { pipe })
      const id = controller.sharedHandle().id
      return {
        fd: fds.write,
        other: fds.read,
        released: async () => reader.tryRead([new Uint8Array(1)]) === PIPE_EOF,
        byKernel: () => lanes.mapped.includes(id),
      }
    },
  },
  {
    name: "terminal hold",
    async open(lanes) {
      const pty = await lanes.b.run<LanePty>(RelayLaneOp.OPEN_PTY, 0, { pid: lanes.pid })
      return {
        fd: pty.master,
        other: pty.slave,
        async released() {
          await lanes.owner.settled()
          return lanes.terminals.readSlot(pty.slot).slave.hangup
        },
        byKernel: () => lanes.releasedTerminals.some(([endpointId]) => endpointId === pty.masterId),
      }
    },
  },
]

/** How the test stops lane B's image. */
interface StopShape {
  readonly name: string
  /** An exec replacement keeps the process; a process stop signals it first. */
  readonly replacing: boolean
}

const stopShapes: readonly StopShape[] = [
  { name: "an exec replacement", replacing: true },
  { name: "a process stop", replacing: false },
]

interface LaunchOptions extends WorkerImageOptions {
  readonly replacing: boolean
}

/** Lane B's Worker as the broker launched and published it, which the test then stops. */
interface LaunchedLane {
  /** Stop the image: whether its Worker's exit was proven. */
  stop(): Promise<boolean>
  readonly terminated: boolean
  /** How many times the stop signalled the process. */
  readonly signalled: number
}

/**
 * The image's view of lane B's Worker. The bootstrap it posts and the handlers it installs stay
 * here, so the relay keeps driving the lane; ending the Worker and its close event are real.
 */
function imageView(worker: Worker, terminated: () => void): Worker {
  const view = {
    postMessage() {},
    onmessage: null,
    onerror: null,
    terminate() {
      terminated()
      return worker.terminate()
    },
    addEventListener: worker.addEventListener.bind(worker),
    removeEventListener: worker.removeEventListener.bind(worker),
  }
  return view as unknown as Worker
}

function launchedLane(
  worker: Worker,
  claim: Int32Array<SharedArrayBuffer>,
  { replacing, ...options }: LaunchOptions,
): LaunchedLane {
  const start = { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/b", at: {} }
  const image = new WorkerImage(
    start,
    new BigInt64Array(1),
    claim,
    outcomeWord(),
    { recoverReservations() {} },
    options,
  )
  const pool = new ReadyWorkerPool()
  let terminated = false
  let signalled = 0
  const view = imageView(worker, () => {
    terminated = true
  })
  image.construct(
    pool,
    () => view,
    () => ({ controlAllocated() {}, stopped() {}, failed() {} }),
    undefined,
    () => {},
  )
  const bootstrap = new MessageChannel()
  image.publish(
    { filesystem: { port: bootstrap.port1 } } as unknown as RuntimeWorkerRequest,
    undefined,
    undefined,
    { message() {}, error() {}, publicationFailed() {} },
  )
  const proven = new Promise<boolean>((resolve) =>
    image.detachExitObserver().observer.whenExited(resolve),
  )
  return {
    async stop() {
      try {
        await image.terminate(replacing, undefined, () => signalled++)
        return await proven
      } finally {
        pool.dispose()
        bootstrap.port1.close()
        bootstrap.port2.close()
      }
    },
    get terminated() {
      return terminated
    },
    get signalled() {
      return signalled
    },
  }
}

function releaseClaim(): Int32Array<SharedArrayBuffer> {
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  return claim
}

async function parked(gate: Int32Array): Promise<void> {
  while (Atomics.load(gate, ReleaseGate.PARKED) === 0)
    await Atomics.waitAsync(gate, ReleaseGate.PARKED, 0).value
}

/** Wait until `end`'s release shows, failing at `RELEASE_CAP_MS`. */
async function releasedEventually(end: HeldEnd): Promise<void> {
  const deadline = performance.now() + RELEASE_CAP_MS
  while (!(await end.released())) {
    if (performance.now() > deadline) throw new Error("the release never showed")
    await blockedWindow()
  }
}

function openGate(gate: Int32Array): void {
  Atomics.store(gate, ReleaseGate.OPEN, 1)
  Atomics.notify(gate, ReleaseGate.OPEN)
}

/** Close `end` on lane B; B stops at the gate, so the answer may never come. */
function closeOnB(lanes: TtyLanes, end: HeldEnd): void {
  lanes.b.run(RelayLaneOp.CLOSE, end.fd).catch(() => {})
}

for (const kind of kinds) {
  for (const shape of stopShapes)
    test(
      `${shape.name} waits for the lane to run the ${kind.name} release it claimed`,
      async () => {
        const claim = releaseClaim()
        const gate = new Int32Array(new SharedArrayBuffer(RELEASE_GATE_BYTES))
        let lost = 0
        try {
          await withTtyLanes(
            async (lanes) => {
              const end = await kind.open(lanes)
              closeOnB(lanes, end)
              await parked(gate)
              expect(releasesClaimed(claim)).toBe(true)
              const lane = launchedLane(lanes.bWorker, claim, {
                replacing: shape.replacing,
                stopUnwindMs: RELEASE_CAP_MS,
                releasesLost: () => lost++,
              })
              const stopping = lane.stop()
              await blockedWindow()
              expect(lane.terminated).toBe(false)
              expect(await end.released()).toBe(false)
              openGate(gate)
              expect(await stopping).toBe(true)
              expect(lane.terminated).toBe(true)
              expect(lane.signalled).toBe(shape.replacing ? 0 : 1)
              expect(lost).toBe(0)
              expect(await end.released()).toBe(true)
              expect(end.byKernel()).toBe(false)
              expect(lanes.faults).toEqual([])
              expect(lanes.owner.faults).toEqual([])
            },
            { bootstrapClaim: claim.buffer, releaseGate: gate.buffer },
          )
        } finally {
          openGate(gate)
        }
      },
      TEST_CAP_MS,
    )

  test(
    `past the bound, a stop reports the lost ${kind.name} release and the Worker's exit still frees it`,
    async () => {
      const claim = releaseClaim()
      const gate = new Int32Array(new SharedArrayBuffer(RELEASE_GATE_BYTES))
      let lost = 0
      try {
        await withTtyLanes(
          async (lanes) => {
            const end = await kind.open(lanes)
            closeOnB(lanes, end)
            await parked(gate)
            const lane = launchedLane(lanes.bWorker, claim, {
              replacing: true,
              stopUnwindMs: SHORT_BOUND_MS,
              releasesLost: () => lost++,
            })
            const stopping = lane.stop()
            await eventually(() => lane.terminated, true)
            expect(lost).toBe(1)
            // The Worker ended holding the release; its exit, once proven, still frees its memory.
            openGate(gate)
            expect(await stopping).toBe(true)
            expect(await end.released()).toBe(false)
            expect(end.byKernel()).toBe(false)
          },
          { bootstrapClaim: claim.buffer, releaseGate: gate.buffer },
        )
      } finally {
        openGate(gate)
      }
    },
    TEST_CAP_MS,
  )

  test(
    `a lane whose image is stopping leaves the ${kind.name} release to the kernel`,
    async () => {
      const claim = releaseClaim()
      const gate = new Int32Array(new SharedArrayBuffer(RELEASE_GATE_BYTES))
      try {
        await withTtyLanes(
          async (lanes) => {
            const end = await kind.open(lanes)
            closeStopAdmission(claim)
            const closed = await lanes.b.run<{ errno: number }>(RelayLaneOp.CLOSE, end.fd)
            expect(closed.errno).toBe(0)
            expect(Atomics.load(gate, ReleaseGate.PARKED)).toBe(0)
            expect(releasesClaimed(claim)).toBe(false)
            // B's next kernel request shows the kernel it collected the reply without claiming it.
            const next = await lanes.b.run<{ errno: number }>(RelayLaneOp.CLOSE, end.other)
            expect(next.errno).toBe(0)
            await eventually(end.byKernel, true)
            // The kernel asks the page for the endpoint before the page makes the release.
            await releasedEventually(end)
            expect(lanes.faults).toEqual([])
            expect(lanes.owner.faults).toEqual([])
          },
          { bootstrapClaim: claim.buffer, releaseGate: gate.buffer },
        )
      } finally {
        openGate(gate)
      }
    },
    TEST_CAP_MS,
  )
}

// A FIFO end is a pipe end the kernel holds for every process: a lane reaches it through the
// kernel's relay and owns no ring reference, so its close hands the lane no release. Lane B opens
// the FIFO read-write, as its only writer, so its open does not wait for a reader. The kernel
// drops the end itself when the description's last reference goes, whether or not the lane's
// image is stopping, and a stop of that image has no release of it to wait for or lose.
test(
  "a FIFO end's close on a stopping image hands the lane no release, and the kernel drops it",
  async () => {
    const claim = releaseClaim()
    const gate = new Int32Array(new SharedArrayBuffer(RELEASE_GATE_BYTES))
    let lost = 0
    try {
      await withRelayLanes(
        async ({ a, b, mkfifo, bWorker }) => {
          expect(mkfifo("p")).toBe(SUCCESS)
          const writer = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
            text: "p",
            rights: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
          })
          expect(writer.errno).toBe(SUCCESS)
          // Nonblocking, so a writer still held shows as EAGAIN rather than parking this thread.
          const reader = openLane(a, "p", {
            rights: RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE,
            fdflags: FDFLAG_NONBLOCK,
          })
          expect(reader.errno).toBe(SUCCESS)
          // Admission stays open for the close: a release handed to the lane here would park it
          // at the gate, so the close only answers if the kernel handed it none.
          expect(await b.run(RelayLaneOp.CLOSE, writer.fd)).toEqual({ errno: SUCCESS })
          expect(Atomics.load(gate, ReleaseGate.PARKED)).toBe(0)
          expect(releasesClaimed(claim)).toBe(false)
          // B's last writer is gone without another request from B: the reader sees EOF.
          expect(readText(a, reader.fd, 16)).toEqual({ errno: SUCCESS, text: "" })
          expect(a.call("fd_close", reader.fd)).toBe(SUCCESS)
          closeStopAdmission(claim)
          const lane = launchedLane(bWorker, claim, {
            replacing: true,
            stopUnwindMs: SHORT_BOUND_MS,
            releasesLost: () => lost++,
          })
          expect(await lane.stop()).toBe(true)
          expect(lost).toBe(0)
        },
        { fifos: true, bootstrapClaim: claim.buffer, releaseGate: gate.buffer },
      )
    } finally {
      openGate(gate)
    }
  },
  TEST_CAP_MS,
)

test(
  "process revocation gives a surviving reader EOF after termination inside a claimed pipe release",
  async () => {
    const registry = new PipePublicationRegistry()
    const claim = releaseClaim()
    const gate = new Int32Array(new SharedArrayBuffer(RELEASE_GATE_BYTES))
    const pipe = new PipeController({ registry, relay: "manual" })
    registry.registerProcess(PIPE_PID)
    const reader = pipe.retain(PIPE_PID, PipeDirection.READ)
    const read = () => reader.tryRead([new Uint8Array(1)])
    try {
      await withTtyLanes(
        async (lanes) => {
          expect(lanes.pid).not.toBe(PIPE_PID)
          const ends = {
            read: pipe.retain(lanes.pid, PipeDirection.READ).handle(),
            write: pipe.retain(lanes.pid, PipeDirection.WRITE).handle(),
          }
          const fds = await lanes.b.run<PipeFds>(RelayLaneOp.PIPE, 0, { pipe: ends })
          const lane = launchedLane(lanes.bWorker, claim, {
            replacing: false,
            stopUnwindMs: SHORT_BOUND_MS,
          })
          lanes.b.run(RelayLaneOp.CLOSE, fds.write).catch(() => {})
          await parked(gate)
          expect(releasesClaimed(claim)).toBe(true)
          expect(read()).toBe(-EAGAIN)
          const stopping = lane.stop()
          await eventually(() => lane.terminated, true)
          openGate(gate)
          expect(await stopping).toBe(true)
          // Native exit alone cannot discharge the reference the lane already claimed.
          expect(read()).toBe(-EAGAIN)
          await lanes.signal(Signal.SIGKILL)
          expect(registry.isRevoked(lanes.pid)).toBe(true)
          // The second reader put the pipe in relay mode. Forward the writer EOF to its delivery ring.
          pipe.pumpRelay()
          expect(read()).toBe(PIPE_EOF)
          reader.close()
          expect(pipe.closed).toBe(true)
          expect(lanes.owner.faults).toEqual([])
        },
        { registry, bootstrapClaim: claim.buffer, releaseGate: gate.buffer },
      )
    } finally {
      openGate(gate)
      reader.close()
      pipe.dispose()
    }
  },
  TEST_CAP_MS,
)
