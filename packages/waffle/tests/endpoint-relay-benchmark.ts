import { RelayLaneOp, type PipeFds } from "./fixtures/relay-lane-ops.js"
import { PIPE_PID, withRelayLanes, type RelayLanes } from "./fixtures/relay-lanes.js"

// What `ENDPOINT_IO` costs a lane next to a ring it maps itself. Lane B, in its own Worker, writes
// `--bytes` bytes to a pipe and reads them back, `--ops` times: once on a pipe B installed, whose
// ring B maps, and once on a pipe lane A installed, which B reaches only through the kernel's
// relay, as a child spawned from a thread reaches the ends its parent's other lanes created.
// Reports the median time per write-and-read round of each over `--runs` runs, on Bun.
//   bun tests/endpoint-relay-benchmark.ts [--runs N] [--ops N] [--bytes N]
const args = process.argv.slice(2)
function count(name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = Number(args[index + 1])
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`${name} must be an integer from 1 to ${max}`)
  return value
}
/** The relay lanes' pipes hold 64 bytes: a round never waits for the reader. */
const PIPE_CAPACITY = 64
const runs = count("--runs", 7)
const ops = count("--ops", 5_000)
const bytes = count("--bytes", 1, PIPE_CAPACITY)
const payload = "x".repeat(bytes)

interface EchoResult {
  readonly errno: number
  readonly ms: number
}

async function echo(lanes: RelayLanes, fds: PipeFds, rounds: number): Promise<number> {
  const result = await lanes.b.run<EchoResult>(RelayLaneOp.ECHO_LOOP, fds.write, {
    target: fds.read,
    text: payload,
    count: rounds,
  })
  if (result.errno !== 0) throw new Error(`echo loop failed with errno ${result.errno}`)
  return result.ms
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

await withRelayLanes(async (lanes) => {
  const controller = lanes.servedPipe()
  const own = await lanes.b.run<PipeFds>(RelayLaneOp.PIPE, 0, {
    pipe: {
      read: controller.retain(PIPE_PID, "read").handle(),
      write: controller.retain(PIPE_PID, "write").handle(),
    },
  })
  const { read, write } = lanes.pipe()
  const relayed = { read, write }
  const warmup = Math.min(ops, 500)
  await echo(lanes, own, warmup)
  await echo(lanes, relayed, warmup)
  const ownMs: number[] = []
  const relayedMs: number[] = []
  for (let run = 0; run < runs; run++) {
    ownMs.push(await echo(lanes, own, ops))
    relayedMs.push(await echo(lanes, relayed, ops))
  }
  const perRound = (ms: number) => (ms * 1000) / ops
  const report = {
    runtime: `bun ${Bun.version}`,
    runs,
    ops,
    bytes,
    ownRoundMicros: perRound(median(ownMs)),
    relayedRoundMicros: perRound(median(relayedMs)),
  }
  console.log(JSON.stringify(report, null, 2))
})
