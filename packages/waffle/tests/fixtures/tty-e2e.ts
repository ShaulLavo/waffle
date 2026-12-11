import { createRuntime, type Runtime, type WorkerSource } from "../../runtime.js"
import { TTY, TTY_SCENARIOS } from "./tty-paths.js"

export type TtyGuests = Record<string, Uint8Array<ArrayBuffer>>

export interface TtyRunOptions {
  readonly guests: TtyGuests
  readonly fsWorker: WorkerSource
  readonly processOwnerWorker?: WorkerSource
  readonly notificationWorker?: WorkerSource
  readonly preview1Worker: WorkerSource
}

export type TtyReports = Record<string, readonly number[]>

const enc = new TextEncoder()
const dec = new TextDecoder()

async function createTtyRuntime(options: TtyRunOptions): Promise<Runtime> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      ...(options.processOwnerWorker ? { processOwner: options.processOwnerWorker } : {}),
      ...(options.notificationWorker ? { notification: options.notificationWorker } : {}),
    },
    filesystem: { storage: "memory" },
  })
  runtime.registerAdapter("tty-test", async (context, service) =>
    service.launchWorker(context, {
      worker: options.preview1Worker,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  )
  for (const [program, source] of Object.entries(options.guests)) {
    runtime.registerProgram(program, { adapter: "tty-test", source })
    await runtime.filesystem.writeFile(program, source, { mode: 0o755 })
  }
  return runtime
}

async function readUntilText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffer: { text: string },
  marker: string,
): Promise<void> {
  while (!buffer.text.includes(marker)) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`TTY output ended before seeing ${JSON.stringify(marker)}`)
    buffer.text += dec.decode(chunk.value, { stream: true })
  }
}

async function runScenario(path: string, options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    const { exit, stdout, stderr } = await runtime.run(path, [], {
      stdout: { limitBytes: 4096 },
      stderr: { limitBytes: 4096 },
    })
    if (exit?.kind !== "exited" || exit.code !== 0) {
      throw new Error(
        `${path} ended with ${JSON.stringify(exit)} stderr=${dec.decode(stderr.bytes)}`,
      )
    }
    const bytes = stdout.bytes
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return Array.from({ length: bytes.byteLength >> 2 }, (_, index) =>
      view.getInt32(index * 4, true),
    )
  } finally {
    await runtime.dispose()
  }
}

async function runHostInteractiveScenario(options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    const tty = runtime.openTerminal({ cols: 90, rows: 30 })
    const reader = tty.output.getReader()
    const acc = { text: "" }

    // 1. Canonical input, echo, raw mode switch, resize + SIGWINCH, raw byte read
    const cmd1 = runtime.spawn(TTY.hostInteractive, [], { terminal: tty })
    await readUntilText(reader, acc, "READY\r\n")
    expectPositive(tty.write(enc.encode("hi\x7fo\n")), "canonical input")
    await readUntilText(reader, acc, "ECHO:ho\r\n")
    await readUntilText(reader, acc, "RAW\r\n")
    tty.resize(120, 44)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expectPositive(tty.write(new Uint8Array([90])), "raw byte")
    await readUntilText(reader, acc, "OK\r\n")
    const res1 = await cmd1.result

    // 2. Sequential spawn on the SAME terminal: Ctrl+C interrupts a tight CPU loop
    const cmd2 = runtime.spawn(TTY.hostCpuLoop, [], { terminal: tty })
    await readUntilText(reader, acc, "SPIN\r\n")
    expectPositive(tty.write(new Uint8Array([3])), "ctrl+c")
    const res2 = await cmd2.result

    tty.close()
    const eof = await reader.read()
    return [
      res1.exit?.kind === "exited" ? res1.exit.code : -1,
      res2.exit?.kind === "signaled" ? res2.exit.code : -1,
      eof.done ? 1 : 0,
    ]
  } finally {
    await runtime.dispose()
  }
}

function expectPositive(n: number, label: string): void {
  if (n <= 0) throw new Error(`expected positive write for ${label}, got ${n}`)
}

async function waitSettle(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => setTimeout(() => resolve("timeout"), ms))
}

async function runHostBackpressureScenario(options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    // 1. Slave -> Host backpressure: slow host `output` stalls 100,000-byte slave writer
    const tty1 = runtime.openTerminal({ cols: 80, rows: 24 })
    let floodSettled = false
    const flood = runtime.spawn(TTY.hostOutputFlood, [], { terminal: tty1 })
    const floodDone = flood.result.then((res) => {
      floodSettled = true
      return res
    })
    await waitSettle(60)
    const stalledWhileUnread = !floodSettled

    const reader1 = tty1.output.getReader()
    let totalRead = 0
    while (totalRead < 100_000) {
      const chunk = await reader1.read()
      if (chunk.done) break
      totalRead += chunk.value.byteLength
    }
    const floodRes = await floodDone
    tty1.close()

    // 2. Host -> Slave backpressure: non-reading slave makes tty.write() return 0 and blocks writable()
    const tty2 = runtime.openTerminal({ cols: 80, rows: 24 })
    const reader2 = tty2.output.getReader()
    const acc = { text: "" }
    const delayed = runtime.spawn(TTY.hostDelayedReader, [], { terminal: tty2 })
    await readUntilText(reader2, acc, "HOLD\r\n")

    const block = new Uint8Array(4096).fill(97)
    let accepted = 0
    let writableBlocked = false
    let pendingWritable: Promise<void> | undefined
    for (let rounds = 0; rounds < 64; rounds++) {
      const n = tty2.write(block)
      if (n > 0) {
        accepted += n
        continue
      }
      const probe = tty2.writable()
      const race = await Promise.race([probe.then(() => "ready" as const), waitSettle(40)])
      if (race === "timeout") {
        writableBlocked = true
        pendingWritable = probe
        break
      }
    }
    // Release the guest to start draining fd 0 -> pending tty.writable() must resolve!
    await runtime.filesystem.writeFile("/go", new Uint8Array([1]))
    if (pendingWritable) await pendingWritable
    const afterResume = tty2.write(new Uint8Array([33])) // sentinel '!'
    await readUntilText(reader2, acc, "DONE\r\n")
    const delayedRes = await delayed.result
    tty2.close()
    const eof2 = await reader2.read()

    return [
      stalledWhileUnread ? 1 : 0,
      totalRead,
      floodRes.exit?.kind === "exited" ? floodRes.exit.code : -1,
      accepted >= 131_072 ? 1 : 0,
      writableBlocked ? 1 : 0,
      afterResume,
      delayedRes.exit?.kind === "exited" ? delayedRes.exit.code : -1,
      eof2.done ? 1 : 0,
    ]
  } finally {
    await runtime.dispose()
  }
}

export async function runTtyScenarios(options: TtyRunOptions): Promise<TtyReports> {
  const reports: Record<string, number[]> = {}
  for (const path of TTY_SCENARIOS) reports[path] = await runScenario(path, options)
  reports[TTY.hostInteractive] = await runHostInteractiveScenario(options)
  reports[TTY.hostOutputFlood] = await runHostBackpressureScenario(options)
  return reports
}

function expectEqual(found: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    found.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}

export function ttyFailures(reports: TtyReports): string[] {
  const found: string[] = []
  // duplex: [ptsBefore=44(ENOENT), ptsLive=0, masterKind=2, slaveKind=2, hasOk=1, rawByte=33('!'), rows=42, cols=132, sigwinch=28, childExit=0, sighup=1, ptsAfter=44(ENOENT)]
  expectEqual(found, "duplex", reports[TTY.duplex], [44, 0, 2, 2, 1, 33, 42, 132, 28, 0, 1, 44])
  // ctrlc: [err=27(EINTR), sig=2(SIGINT), ioctlRc=0, firstByte=111('o'), childExit=0]
  expectEqual(found, "ctrlc", reports[TTY.ctrlc], [27, 2, 0, 111, 0])
  // grandchild: [inheritedFlags=4, badExec=-44(ENOENT), cloexecErr=8(EBADF), afterFlags=0, 'g'=103, '\r'=13, childExit=0, eioErr=29(EIO)]
  expectEqual(found, "grandchild", reports[TTY.grandchild], [4, -44, 8, 0, 103, 13, 0, 29])
  // poll: [nevents=1, ud=20(pipe), nevents=1, ud=10(tty), nbytes=0, flags, fionread=4, zeroRead=0, eofRead=0, lineRead=4];
  // the readable slave's flags are 0x8500: REVENTS | IN | OUT in the poll state bits of docs/host-abi.md.
  expectEqual(found, "poll", reports[TTY.poll], [1, 20, 1, 10, 0, 0x8500, 4, 0, 0, 4])
  // hostInteractive: [interactiveExit=0, ctrlcSignal=2(SIGINT), eof=1]
  expectEqual(found, "hostInteractive", reports[TTY.hostInteractive], [0, 2, 1])
  // hostBackpressure: [stalled=1, totalRead=100000, floodExit=0, filledIngress=1, writableBlocked=1, afterResume=1, delayedExit=0, eof=1]
  expectEqual(
    found,
    "hostBackpressure",
    reports[TTY.hostOutputFlood],
    [1, 100000, 0, 1, 1, 1, 0, 1],
  )
  return found
}
