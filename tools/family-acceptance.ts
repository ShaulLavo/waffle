import type { Runtime } from "@waffle-os/runtime"
import {
  createSharedControlAllocator,
  createWorkerProcessTransport,
  WorkerPipeHost,
  type DescriptorBinding,
  type ProcessExit,
  type RuntimeSupervisor,
  publishHostSpawn,
  Signal,
} from "@waffle-os/runtime/adapter/host"
import {
  DescriptorTable,
  FilesystemClient,
  createFilesystemDescriptorCodec,
  createRuntimeTerminalCodec,
  workerProcessPipeRegistry,
  ownerAttachmentPort,
  WorkerProcessClient,
  type WorkerProcessMessage,
  SignalClaim,
} from "@waffle-os/runtime/adapter/worker"
import {
  installPrograms,
  type GuestLauncher,
  type ProgramInstallation,
  type ProgramPackage,
} from "@waffle-os/runtime/programs"
import cutTrFixture from "../packages/coreutils/fixtures/cut-tr.json" with { type: "json" }
import { seedFindTree } from "../packages/findutils/provenance/bash/tests/helpers/find-cases.ts"
import grepFixture from "../packages/grep/tests/fixtures/grep-usage-cases.json" with { type: "json" }
import { rgCases } from "../packages/ripgrep/tests/helpers/rg-fixtures.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PIPE_READ_RIGHTS = (1n << 1n) | (1n << 21n) | (1n << 27n)
const FILE_READ_RIGHTS = PIPE_READ_RIGHTS | (1n << 2n) | (1n << 5n)
const DIR_READ_RIGHTS = (1n << 14n) | (1n << 21n)
const WRITE_RIGHTS = (1n << 6n) | (1n << 21n) | (1n << 27n)

/** The access a redirected file opens with, in the public open-access domain. */
const RedirectAccess = {
  READ: "read",
  WRITE: "write",
} as const satisfies Record<string, Parameters<FilesystemClient["openAsync"]>[1]["access"]>
const PATH = "/usr/bin:/bin"

export interface FamilyAcceptanceAssets {
  readonly coreutils: ProgramPackage
  readonly findutils: ProgramPackage
  readonly grep: ProgramPackage
  readonly sed: ProgramPackage
  readonly ripgrep: ProgramPackage
}

export interface LaunchRequest {
  readonly executable: string
  readonly argv: string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly fds: DescriptorBinding[]
}

interface LaunchRecord extends Omit<LaunchRequest, "fds"> {
  readonly fds: readonly number[]
}

export interface Execution {
  readonly exit: ProcessExit
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly launches: readonly LaunchRecord[]
}

export interface RunningProgram {
  readonly exit: Promise<ProcessExit>
  readonly interrupt: () => Promise<void>
}

export interface FamilyAcceptanceCase {
  readonly name: string
  readonly family: keyof FamilyAcceptanceAssets
  readonly run: (session: FamilyAcceptanceSession) => Promise<void>
}

export interface FamilyAcceptanceSession {
  readonly runtime: Runtime
  readonly filesystem: Runtime["filesystem"]
  readonly descriptors: DescriptorTable
  exec(request: LaunchRequest): Promise<Execution>
  spawn(request: LaunchRequest): Promise<RunningProgram>
  filledPipe(input: string | Uint8Array): number
  pipe(): ReturnType<WorkerPipeHost["createPipe"]>
  outputFile(path: string): Promise<number>
  inputFile(path: string, offset?: number, rights?: bigint): Promise<number>
  directoryFile(path: string, rights?: bigint): Promise<number>
  outputBytes(): { stdout: number; stderr: number }
  resetOutput(): void
  waitForOutput(text: string): Promise<void>
  /** POSIX `umask` of the session's root process, which each program it spawns inherits. */
  umask(mask: number): number
  dispose(): Promise<void>
}

export interface FamilyAcceptanceOptions {
  readonly runtime: Runtime
  readonly workerUrl: URL
  readonly assets: FamilyAcceptanceAssets
  readonly cases?: readonly FamilyAcceptanceCase[]
}

interface InstalledSession {
  readonly session: FamilyAcceptanceSession
  readonly installation: ProgramInstallation
}

interface ProgramAcceptanceOptions {
  readonly runtime: Runtime
  readonly workerUrl: URL
  readonly packages: readonly ProgramPackage[]
  readonly redirectFiles?: boolean
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function required<T>(value: T | undefined, label: string): T {
  assert(value !== undefined, `Missing frozen fixture: ${label}`)
  return value
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

function bytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? encoder.encode(value) : value
}

function base64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

function request(
  argv: string[],
  cwd = "/",
  fds: DescriptorBinding[] = [],
  closed: readonly number[] = [],
): LaunchRequest {
  const program = required(argv[0], "argv[0]")
  return {
    executable: `/usr/bin/${program}`,
    argv,
    cwd,
    env: { PATH, PWD: cwd },
    fds: [0, 1, 2]
      .filter((fd) => !closed.includes(fd) && !fds.some((binding) => binding.child === fd))
      .map((fd) => ({ child: fd, parent: fd }))
      .concat(fds),
  }
}

function stdinRequest(
  session: FamilyAcceptanceSession,
  argv: string[],
  input: string | Uint8Array,
): LaunchRequest {
  const parent = session.filledPipe(input)
  return request(argv, "/", [{ child: 0, parent }])
}

function expectBytes(actual: Uint8Array, expected: string | Uint8Array, label: string) {
  const wanted = bytes(expected)
  assert(
    actual.length === wanted.length,
    `${label}: byte length ${actual.length} != ${wanted.length}; actual=${JSON.stringify(decoder.decode(actual))}`,
  )
  for (let index = 0; index < actual.length; index++) {
    assert(actual[index] === wanted[index], `${label}: byte ${index} differs`)
  }
}

function expectExit(exit: ProcessExit, code: number) {
  assert(
    exit.kind === "exited" && exit.code === code,
    `Unexpected process exit: ${JSON.stringify(exit)}`,
  )
}

/** A signal's default action ended the process; its wait status is 128 plus the signal. */
function expectSignaled(exit: ProcessExit, signal: number) {
  assert(
    exit.kind === "signaled" && exit.code === signal && exit.status === 128 + signal,
    `Unexpected process exit: ${JSON.stringify(exit)}`,
  )
}

function normalizedEnv(env: Record<string, string>) {
  return JSON.stringify(Object.entries(env).sort(([left], [right]) => left.localeCompare(right)))
}

function expectLaunch(result: Execution, expected: LaunchRequest) {
  assert(result.launches.length === 1, `Expected one launch, got ${result.launches.length}`)
  const actual = required(result.launches[0], "launch record")
  assert(actual.executable === expected.executable, "Executable changed at launch")
  assert(JSON.stringify(actual.argv) === JSON.stringify(expected.argv), "argv changed at launch")
  assert(actual.cwd === expected.cwd, `cwd changed at launch: ${actual.cwd}`)
  assert(normalizedEnv(actual.env) === normalizedEnv(expected.env), "env changed at launch")
  assert(
    JSON.stringify(actual.fds) ===
      JSON.stringify(expected.fds.map((binding) => binding.child).sort((a, b) => a - b)),
    `Delivered descriptors changed: ${JSON.stringify(actual.fds)}`,
  )
}

function expectExecution(
  result: Execution,
  launched: LaunchRequest,
  status: number,
  stdout: string | Uint8Array,
  stderr: string | Uint8Array = "",
) {
  expectExit(result.exit, status)
  expectBytes(result.stdout, stdout, "stdout")
  expectBytes(result.stderr, stderr, "stderr")
  expectLaunch(result, launched)
}

interface Output {
  readonly stdout: Uint8Array[]
  readonly stderr: Uint8Array[]
}

class Session implements FamilyAcceptanceSession {
  readonly filesystem: Runtime["filesystem"]

  constructor(
    readonly runtime: Runtime,
    private readonly service: Awaited<ReturnType<Runtime["processes"]>>,
    private readonly client: WorkerProcessClient,
    private readonly supervisor: RuntimeSupervisor,
    private readonly pid: number,
    private readonly pipes: WorkerPipeHost,
    private readonly notices: WorkerProcessMessage[],
    private readonly launches: LaunchRecord[],
    readonly descriptors: DescriptorTable,
    private readonly output: Output,
    /** The root's one filesystem client for the session's lifetime: its umask and redirects. */
    private readonly files: FilesystemClient,
    private readonly redirectFiles: boolean,
  ) {
    this.filesystem = runtime.filesystem
  }

  umask(mask: number): number {
    return this.files.umask(mask)
  }

  private async flush() {
    for (;;) {
      const message = this.notices.shift()
      if (!message) return
      await this.service.runtimeMessage(message, this.pid)
    }
  }

  private readonly children = new Set<number>()

  async spawn(launched: LaunchRequest): Promise<RunningProgram> {
    const child = await publishHostSpawn(this.client, this.pid, {
      executable: launched.executable,
      argv: launched.argv,
      env: launched.env,
      cwd: launched.cwd,
      job: -1,
      fds: launched.fds,
    })
    this.children.add(child)
    await this.flush()
    await this.service.admitted(child)
    return {
      interrupt: () => this.service.kill(child, Signal.SIGINT),
      exit: this.supervisor
        .waitForExit(this.pid, child)
        .then(async (exit) => {
          this.client.wait(this.pid, child)
          await this.flush()
          return exit
        })
        .finally(() => {
          this.children.delete(child)
        }),
    }
  }

  async exec(launched: LaunchRequest): Promise<Execution> {
    const stdout = this.output.stdout.length
    const stderr = this.output.stderr.length
    const launches = this.launches.length
    const running = await this.spawn(launched)
    return {
      exit: await running.exit,
      stdout: concat(this.output.stdout.slice(stdout)),
      stderr: concat(this.output.stderr.slice(stderr)),
      launches: this.launches.slice(launches),
    }
  }

  filledPipe(input: string | Uint8Array): number {
    const [reader, writer] = this.pipes.createPipe()
    const payload = bytes(input)
    assert(writer.write([payload]) === payload.length, "Short acceptance pipe write")
    writer.close?.()
    return this.descriptors.open(reader, PIPE_READ_RIGHTS, 0n)
  }

  pipe() {
    return this.pipes.createPipe()
  }

  async outputFile(path: string) {
    return this.openPathDescriptor(path, "file", RedirectAccess.WRITE, WRITE_RIGHTS, 0)
  }

  async inputFile(path: string, offset = 0, rights = FILE_READ_RIGHTS) {
    return this.openPathDescriptor(path, "file", RedirectAccess.READ, rights, offset)
  }

  async directoryFile(path: string, rights = DIR_READ_RIGHTS) {
    return this.openPathDescriptor(path, "directory", RedirectAccess.READ, rights, 0)
  }

  /**
   * The root's filesystem lane takes one request at a time, and a page's main thread cannot block:
   * every file operation runs asynchronously on this chain, in order.
   */
  private lane: Promise<void> = Promise.resolve()
  private readonly releaseFailures: unknown[] = []

  private onLane<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lane.then(operation)
    this.lane = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Close `handle` on the lane; `dispose` reports a close that failed. */
  private releaseLater(handle: number) {
    this.onLane(() => this.files.releaseAsync(handle)).catch((error: unknown) => {
      this.releaseFailures.push(error)
    })
  }

  private async openPathDescriptor(
    path: string,
    kind: "file" | "directory",
    access: (typeof RedirectAccess)[keyof typeof RedirectAccess],
    rights: bigint,
    offset: number,
  ) {
    assert(this.redirectFiles, "Expected a session with redirected files")
    const files = this.files
    const directory = kind === "directory"
    const handle = await this.onLane(() => files.openAsync(path, { access, directory }))
    try {
      if (!directory && offset !== 0) {
        await this.onLane(() => files.seekAsync(handle, BigInt(offset), "set"))
      }
      const resource = directory
        ? ({ kind: "directory", handle } as const)
        : ({ kind: "file", handle, append: false } as const)
      return this.descriptors.open(resource, rights, 0n, () => this.releaseLater(handle))
    } catch (error) {
      // Report the open's failure; a failed close of the handle shows up at `dispose`.
      this.releaseLater(handle)
      throw error
    }
  }

  outputBytes() {
    return {
      stdout: this.output.stdout.reduce((sum, bytes) => sum + bytes.length, 0),
      stderr: this.output.stderr.reduce((sum, bytes) => sum + bytes.length, 0),
    }
  }

  resetOutput() {
    this.output.stdout.length = 0
    this.output.stderr.length = 0
    this.launches.length = 0
  }

  async waitForOutput(text: string) {
    const deadline = performance.now() + 10_000
    while (!decoder.decode(concat(this.output.stdout)).includes(text)) {
      assert(performance.now() < deadline, `Timed out waiting for output: ${text}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  async dispose() {
    try {
      await Promise.all(
        Array.from(this.children, (child) => this.service.kill(child, Signal.SIGKILL)),
      )
      this.children.clear()
    } finally {
      this.descriptors.dispose()
      await this.lane
      this.files.dispose()
    }
    // Reached only when the children were killed: a failed kill is the error to report then.
    if (this.releaseFailures.length > 0) {
      throw new AggregateError(this.releaseFailures, "A redirected file failed to close")
    }
  }
}

function recordOutput(output: Output, fd: number, payload: Uint8Array) {
  if (fd === 1) output.stdout.push(Uint8Array.from(payload))
  else if (fd === 2) output.stderr.push(Uint8Array.from(payload))
}

async function createSession(
  runtime: Runtime,
  launches: LaunchRecord[],
  redirectFiles: boolean,
): Promise<Session> {
  const service = await runtime.processes()
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  })
  const rootFilesystem = runtime.filesystem.createIdentity()
  transport.data = { filesystem: rootFilesystem }
  const output: Output = { stdout: [], stderr: [] }
  await service.adoptRuntimeRoot(transport, {
    memory: [],
    output: (fd, payload) => recordOutput(output, fd, payload),
  })
  const notices: WorkerProcessMessage[] = []
  const descriptors = new DescriptorTable()
  // One client per root lane: reconnecting the same identity would restart its request numbering.
  // Redirected files are the root's own descriptors: SPAWN_FDS clones them from its VFS pid.
  const files = new FilesystemClient(runtime.filesystem.connect(rootFilesystem))
  try {
    const pipes = new WorkerPipeHost({
      allocateShared: createSharedControlAllocator(
        service.rootControlGrant(transport.pid),
        (buffer) => service.rootControlAllocated(transport.pid, buffer),
      ),
      transport,
      registry: workerProcessPipeRegistry(transport),
      // The root's pipes reach the owner on its image's attachment port, as a guest's would.
      notice: (handle) => ownerAttachmentPort(service.processOwner(transport.pid)).postPipe(handle),
    })
    for (const fd of [0, 1, 2]) {
      descriptors.openAt(
        fd,
        {
          kind: "terminal",
          read: () => 0,
          write: () => 0,
          readiness: () => ({ readable: true, writable: true, hangup: fd === 0 }),
        },
        fd === 0 ? PIPE_READ_RIGHTS : WRITE_RIGHTS,
        0n,
      )
    }
    const terminalCodec = createRuntimeTerminalCodec({ descriptors, fallback: pipes.codec() })
    const client = new WorkerProcessClient({
      transport,
      descriptors,
      codec: terminalCodec,
      processOwner: service.processOwner(transport.pid),
      // The root is the process's only image, so it claims its catchable signals.
      signalClaim: SignalClaim.MAIN,
      ...(redirectFiles
        ? {
            describeSpawn: () => ({
              codec: createRuntimeTerminalCodec({
                descriptors,
                fallback: pipes.codec(createFilesystemDescriptorCodec(files)),
              }),
            }),
          }
        : {}),
      postMessage: (message) => notices.push(message),
    })
    const supervisor = await service.ready()
    return new Session(
      runtime,
      service,
      client,
      supervisor,
      transport.pid,
      pipes,
      notices,
      launches,
      descriptors,
      output,
      files,
      redirectFiles,
    )
  } catch (error) {
    descriptors.dispose()
    files.dispose()
    throw error
  }
}

async function createInstalledSession(
  options: ProgramAcceptanceOptions,
): Promise<InstalledSession> {
  const { runtime, packages, workerUrl, redirectFiles = false } = options
  const launches: LaunchRecord[] = []
  const launcher: GuestLauncher = (context, service) => {
    launches.push({
      executable: context.request.executable,
      argv: context.request.argv.slice(),
      cwd: context.request.cwd,
      env: { ...context.request.env },
      // The broker consumes request bindings; the installed descriptor table is authoritative.
      fds: context.descriptors.inheritable(),
    })
    return service.launchWorker(context, {
      worker: workerUrl.href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    })
  }
  const installation = await installPrograms(runtime, packages, { launcher })
  try {
    return { session: await createSession(runtime, launches, redirectFiles), installation }
  } catch (error) {
    await installation.dispose()
    throw error
  }
}

async function runCases(session: FamilyAcceptanceSession, cases: readonly FamilyAcceptanceCase[]) {
  const completed: string[] = []
  const errors: unknown[] = []
  for (const acceptanceCase of cases) {
    const error = await runCase(session, acceptanceCase)
    if (error) errors.push(error)
    else completed.push(acceptanceCase.name)
  }
  if (!errors.length) return completed
  throw failureReport(
    `Family acceptance failures; completed ${completed.length}/${cases.length}`,
    errors,
  )
}

/**
 * An `AggregateError` whose message lists each failure and its causes, so a reporter that prints
 * only the message or stack, such as the browser page's JSON, still shows why each one failed.
 */
function failureReport(header: string, errors: readonly unknown[]): AggregateError {
  const lines = [header].concat(errors.map((error) => describeFailure(error, "  ")))
  return new AggregateError(errors, lines.join("\n"))
}

/** One failure with its causes. An `AggregateError` contributes its first line and its members. */
function describeFailure(error: unknown, indent: string): string {
  if (error instanceof AggregateError) {
    const members = error.errors.map((member) => describeFailure(member, indent + "  "))
    return [indent + error.message.split("\n", 1)[0]].concat(members).join("\n")
  }
  if (!(error instanceof Error)) return indent + describeValue(error)
  if (error.cause === undefined) return indent + (error.stack ?? `${error.name}: ${error.message}`)
  return `${indent}${error.message}:\n${describeFailure(error.cause, indent + "  ")}`
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export async function runFamilyAcceptance(options: FamilyAcceptanceOptions): Promise<string[]> {
  const { assets } = options
  const packages = [assets.coreutils, assets.findutils, assets.grep, assets.sed, assets.ripgrep]
  return withProgramAcceptance({ ...options, packages }, (session) =>
    runCases(session, options.cases ?? familyAcceptanceCases),
  )
}

export async function withProgramAcceptance<Result>(
  options: ProgramAcceptanceOptions,
  run: (session: FamilyAcceptanceSession) => Promise<Result>,
): Promise<Result> {
  const installed = await createInstalledSession(options)
  // Promise.try settles a callback that throws before it returns a promise, so cleanup still runs.
  const outcome = await Promise.try(run, installed.session).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  const cleanup = await disposeAcceptance(installed).then(
    () => undefined,
    (error: unknown) => ({ error }),
  )
  // A cleanup failure never hides the run's own report: both reach the caller.
  if (!outcome.ok && cleanup)
    throw failureReport("Family acceptance failed, and so did its cleanup", [
      outcome.error,
      cleanup.error,
    ])
  if (!outcome.ok) throw outcome.error
  if (cleanup) throw cleanup.error
  return outcome.value
}

async function disposeAcceptance({ session, installation }: InstalledSession) {
  try {
    await session.dispose()
    assert(
      session.descriptors.inheritable().length === 0,
      "Acceptance descriptors survived disposal",
    )
  } finally {
    await installation.dispose()
  }
}

async function coreutils(session: FamilyAcceptanceSession) {
  const fixture = required(
    cutTrFixture.cases.find((entry) => entry.name === "cut relative file cwd"),
    "cut relative file cwd",
  )
  await session.filesystem.mkdirp("/work")
  await session.filesystem.writeFile("/work/cut-input", "a:b:c\n")
  const launched = request(["cut", "-d:", "-f2", "cut-input"], "/work")
  const result = await session.exec(launched)
  expectExecution(result, launched, fixture.status, base64(fixture.stdoutBase64))
}

async function find(session: FamilyAcceptanceSession) {
  await seedFindTree(session.runtime)
  const launched = request(["find", "sub", "-type", "f", "-size", "2c"], "/tree")
  const result = await session.exec(launched)
  expectExecution(result, launched, 0, "sub/b.txt\n")
}

async function xargs(session: FamilyAcceptanceSession) {
  const launched = stdinRequest(session, ["xargs"], "one two\nthree\n")
  expectExecution(await session.exec(launched), launched, 0, "one two three\n")
}

async function grep(session: FamilyAcceptanceSession) {
  const fixture = required(
    grepFixture.find((entry) => entry.name === "numbered inverted ignore case"),
    "numbered inverted ignore case",
  )
  const launched = stdinRequest(session, ["grep", "-nvi", "hit"], "hit\nMISS\nHIT\n")
  const result = await session.exec(launched)
  expectExecution(result, launched, fixture.status, fixture.stdout)
  assert(!fixture.stderrPresent, "Frozen grep case unexpectedly requires stderr")
}

async function sed(session: FamilyAcceptanceSession) {
  const launched = stdinRequest(session, ["sed", "s/foo/ONE/"], "foo\nbar")
  expectExecution(await session.exec(launched), launched, 0, "ONE\nbar")
}

async function ripgrep(session: FamilyAcceptanceSession) {
  const fixture = required(
    rgCases.find((entry) => entry.name === "explicit stdin"),
    "ripgrep explicit stdin",
  )
  const launched = stdinRequest(session, ["rg", "-n", "needle", "-"], fixture.stdin)
  const result = await session.exec(launched)
  expectExecution(result, launched, fixture.status, fixture.stdout, fixture.error)
}

export async function checkSearchStreams(
  session: FamilyAcceptanceSession,
  tool: "grep" | "rg",
  flags: readonly string[],
) {
  const cwd = `/${tool}-stream`
  const file = "x".repeat(180)
  const outputPath = `${cwd}/output`
  const argv: string[] = [tool]
  await session.filesystem.mkdirp(cwd)
  const largeLines = 17 * 1024
  await session.filesystem.writeFile(
    `${cwd}/large`,
    `${"x".padEnd(1023, " ")}\n`.repeat(largeLines),
  )
  const count = request(argv.concat(flags, "-H", "-c", "x", "large"), cwd)
  expectExecution(await session.exec(count), count, 0, `large:${largeLines}\n`)

  const outputLines = 200_000
  await session.filesystem.writeFile(`${cwd}/${file}`, "x\n".repeat(outputLines))
  await session.filesystem.writeFile(outputPath, "")
  const parent = await session.outputFile(outputPath)
  try {
    const search = request(argv.concat(flags, "-H", "x", file), cwd, [{ child: 1, parent }])
    expectExecution(await session.exec(search), search, 0, "")
    const output = await session.filesystem.stat(outputPath)
    assert(output?.size === outputLines * `${file}:x\n`.length, `Incomplete ${tool} output`)
  } finally {
    session.descriptors.close(parent)
  }
}

async function envDescriptors(session: FamilyAcceptanceSession) {
  const seven = session.filledPipe("one\ntwo\n")
  const forwarded = request(["env", "grep", "tw", "/dev/fd/7"], "/", [{ child: 7, parent: seven }])
  const forwardedResult = await session.exec(forwarded)
  expectExecution(
    { ...forwardedResult, launches: forwardedResult.launches.slice(0, 1) },
    forwarded,
    0,
    "two\n",
  )
  expectLaunch(
    { ...forwardedResult, launches: forwardedResult.launches.slice(1) },
    {
      executable: "/usr/bin/grep",
      argv: ["grep", "tw", "/dev/fd/7"],
      cwd: "/",
      env: forwarded.env,
      fds: [0, 1, 2, 7].map((fd) => ({ child: fd, parent: fd })),
    },
  )
  const unbound = request(["cat", "/dev/fd/5"])
  const missing = await session.exec(unbound)
  expectExit(missing.exit, 1)
  expectBytes(missing.stdout, "", "unbound descriptor stdout")
  expectLaunch(missing, unbound)
}

async function interruption(session: FamilyAcceptanceSession) {
  session.resetOutput()
  const [reader, writer] = session.pipe()
  try {
    const first = encoder.encode("first\n")
    assert(writer.write([first]) === first.length, "Short interruption pipe write")
    const stdin = session.descriptors.open(reader, PIPE_READ_RIGHTS, 0n)
    const running = await session.spawn(request(["cat"], "/", [{ child: 0, parent: stdin }]))
    await session.waitForOutput("first\n")
    await running.interrupt()
    // cat leaves SIGINT at its default action, so the signal ends it.
    expectSignaled(await running.exit, Signal.SIGINT)
  } finally {
    writer.close?.()
  }
}

export const familyAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  { name: "cat aliases, seq, tail and mkdir", family: "coreutils", run: ordinaryCooperative },
  { name: "which uses live executable access", family: "coreutils", run: which },
  { name: "explicitly closed stdout remains closed", family: "coreutils", run: closedStdout },
  { name: "coreutils cut cwd and shared filesystem", family: "coreutils", run: coreutils },
  { name: "find exact byte size", family: "findutils", run: find },
  { name: "xargs internal echo", family: "findutils", run: xargs },
  { name: "grep numbered inverted bytes", family: "grep", run: grep },
  { name: "sed unterminated output", family: "sed", run: sed },
  { name: "ripgrep explicit stdin", family: "ripgrep", run: ripgrep },
  {
    name: "env forwards descriptors and unbound fd fails",
    family: "coreutils",
    run: envDescriptors,
  },
  { name: "cat interrupted on an open pipe", family: "coreutils", run: interruption },
  {
    name: "/proc/self names each program from the owner's rows",
    family: "coreutils",
    run: procSelf,
  },
]

/**
 * Real programs read their own `/proc/self`: `cat` its status, also after `env` execs it, `ls -l`
 * its descriptors and its executable link, and `find -printf %l` the same link through `readlink`.
 */
async function procSelf(session: FamilyAcceptanceSession) {
  const status = await session.exec(request(["cat", "/proc/self/status"]))
  expectExit(status.exit, 0)
  const text = decoder.decode(status.stdout)
  assert(text.startsWith("Name:\tcat\nState:\tR (running)\n"), `cat status: ${text}`)
  const pid = /^Pid:\t(\d+)$/m.exec(text)?.[1]
  assert(pid && text.includes(`Tgid:\t${pid}\n`), `cat status pid: ${text}`)
  // `env` execs `cat`, so the same pid now names the program it became.
  const execd = await session.exec(request(["env", "cat", "/proc/self/status"]))
  expectExit(execd.exit, 0)
  const execdText = decoder.decode(execd.stdout)
  assert(execdText.startsWith("Name:\tcat\n"), `env exec cat status: ${execdText}`)
  const link = await session.exec(request(["find", "/proc/self/exe", "-printf", "%l\\n"]))
  expectExit(link.exit, 0)
  expectBytes(link.stdout, "/usr/bin/find\n", "find readlink /proc/self/exe")
  const exe = await session.exec(request(["ls", "-l", "/proc/self/exe"]))
  expectExit(exe.exit, 0)
  const exeLine = decoder.decode(exe.stdout)
  assert(exeLine.trimEnd().endsWith("/proc/self/exe -> /usr/bin/ls"), `ls -l exe: ${exeLine}`)
  const fds = await session.exec(request(["ls", "-l", "/proc/self/fd"]))
  expectExit(fds.exit, 0)
  const listing = decoder.decode(fds.stdout)
  for (const fd of [0, 1, 2])
    assert(new RegExp(` ${fd} -> `).test(listing), `ls -l /proc/self/fd lacks ${fd}: ${listing}`)
}

async function ordinaryCooperative(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/family-lines", "alpha\nbeta\n")
  for (const executable of ["/usr/bin/cat", "/bin/cat"]) {
    const launched = { ...request(["cat", "/family-lines"]), executable }
    expectExecution(await session.exec(launched), launched, 0, "alpha\nbeta\n")
  }
  const seq = request(["seq", "3"])
  expectExecution(await session.exec(seq), seq, 0, "1\n2\n3\n")
  const tail = request(["tail", "-n", "1", "/family-lines"])
  expectExecution(await session.exec(tail), tail, 0, "beta\n")
  const mkdir = request(["mkdir", "-p", "/made/by/guest"])
  expectExecution(await session.exec(mkdir), mkdir, 0, "")
  assert(
    (await session.filesystem.lookup("/made/by/guest"))?.kind === "dir",
    "mkdir did not create its directory",
  )
}

async function which(session: FamilyAcceptanceSession) {
  const launched = request(["which", "grep", "env"])
  expectExecution(await session.exec(launched), launched, 0, "/usr/bin/grep\n/usr/bin/env\n")
  await whichThroughSymlink(session)
}

// The page's main thread cannot block, so the links go through the asynchronous rooted API.
async function seedSymlinks(runtime: Runtime, links: readonly (readonly [string, string])[]) {
  const root = await runtime.filesystem.root("/")
  try {
    for (const [path, target] of links) await root.symlink(target, path.slice(1))
  } finally {
    await root.close()
  }
}

async function whichThroughSymlink(session: FamilyAcceptanceSession) {
  const fixture = "/family-which-symlink"
  const cwd = `${fixture}/work`
  const real = `${fixture}/real`
  try {
    await session.filesystem.mkdirp(cwd)
    await session.filesystem.mkdirp(`${real}/bin`)
    await seedSymlinks(session.runtime, [
      [`${cwd}/bin-link`, `${real}/bin`],
      [`${real}/seq`, "/usr/bin/seq"],
      [`${cwd}/seq`, "/usr/bin/echo"],
    ])
    const query = request(["which", "seq"], cwd)
    query.env.PATH = "bin-link/.."
    const found = await session.exec(query)
    expectExit(found.exit, 0)
    const replay = {
      ...request(["seq", "3"], cwd),
      executable: decoder.decode(found.stdout).trimEnd(),
    }
    expectExecution(await session.exec(replay), replay, 0, "1\n2\n3\n")
    expectExecution(found, query, 0, `${cwd}/bin-link/../seq\n`)
  } finally {
    await session.filesystem.remove(fixture)
  }
}

async function closedStdout(session: FamilyAcceptanceSession) {
  const launched = request(["seq", "3"], "/", [], [1])
  const result = await session.exec(launched)
  expectExit(result.exit, 1)
  expectBytes(result.stdout, "", "closed stdout")
  expectLaunch(result, launched)
}

async function runCase(session: FamilyAcceptanceSession, acceptanceCase: FamilyAcceptanceCase) {
  try {
    await acceptanceCase.run(session)
    console.log(`Passed family acceptance: ${acceptanceCase.name}`)
    return undefined
  } catch (error) {
    return new Error(acceptanceCase.name, { cause: error })
  }
}
