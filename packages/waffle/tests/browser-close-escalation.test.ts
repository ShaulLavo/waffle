import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium, firefox, webkit } from "playwright"
import {
  describeProcesses,
  inExit,
  launchTracked,
  LaunchedBrowserProcesses,
  leaderAt,
  liveInGroup,
  signalGroup,
  UnprovenGroupError,
  type BrowserLeader,
  type GroupExit,
  type GroupExitRound,
  type BrowserProcessTree,
  type Signalled,
} from "../testing/browser-processes.ts"
import {
  closeBrowserResources,
  fencedOrphanWait,
  stopBrowserResource,
  type BrowserResourceOwner,
  type OrphanWait,
} from "../testing/process-recycling-browser-runner-control.ts"
import { navigateTestPage } from "../testing/browser-navigation.ts"
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts"
import { ESRCH, ProcessHandle } from "../testing/pidfd.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

const linuxTest = process.platform === "linux" ? test : test.skip
/** How long a fixture waits for its processes to start or stop. */
const FIXTURE_MS = 10_000

function stat(pid: number): { state: string; parent: number } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    return { state: fields[0] ?? "", parent: Number(fields[1]) }
  } catch {
    return undefined
  }
}
const alive = (pid: number): boolean => (stat(pid)?.state ?? "Z") !== "Z"
/** The `stat` of every thread of `pid`; a thread that exits before its read is undefined. */
function threadStats(pid: number): (string | undefined)[] {
  const read = (task: string): string | undefined => {
    try {
      return readFileSync(`/proc/${pid}/task/${task}/stat`, "latin1")
    } catch {
      return undefined
    }
  }
  return readdirSync(`/proc/${pid}/task`).map(read)
}

async function eventually(
  condition: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = performance.now() + FIXTURE_MS
  while (!(await condition())) {
    if (performance.now() >= deadline) throw new Error(`${what} within ${FIXTURE_MS} ms`)
    await Bun.sleep(10)
  }
}

async function waitForFile(path: string): Promise<string> {
  let text = ""
  await eventually(() => {
    text = existsSync(path) ? readFileSync(path, "utf8") : ""
    return text !== ""
  }, `${path} was not written`)
  return text
}

/** Settles `operation` within the fixture bound; a rejection is expected after a kill. */
async function settledWithin(operation: Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), FIXTURE_MS)
  })
  try {
    await Promise.race([operation.catch(() => {}), late])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs every step even when one throws, and returns the errors in order. */
async function runAll(steps: readonly (() => unknown)[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** Runs `body`, then every cleanup even when one throws. The body's error wins. */
async function guarded(
  body: () => Promise<void>,
  cleanups: readonly (() => unknown)[],
): Promise<void> {
  const errors = await runAll([body])
  errors.push(...(await runAll(cleanups)))
  if (errors.length) throw errors[0]
}

/** Waits for the signalled processes to exit, then releases their handles. */
async function confirmGone(signalled: Signalled, what: string): Promise<void> {
  try {
    await eventually(async () => (await signalled.remaining()).length === 0, what)
  } finally {
    signalled.release()
  }
}

const idle = "setInterval(() => {}, 1000)"

const caught = (error: unknown): unknown => error
const pidOf = (handle: ProcessHandle): number => handle.pid
/** Signal 0 through `handle`: ESRCH once it is closed or its process was reaped. */
const probe = (handle: ProcessHandle): number => handle.signal(0)

/** `pid`'s children, from every thread's list. */
function childrenOf(pid: number): number[] {
  const text = readdirSync(`/proc/${pid}/task`)
    .map((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8"))
    .join(" ")
  return text.split(" ").filter(Boolean).map(Number)
}

/** Holds `pid` when it is `parent`'s child, opening the pidfd before the check. */
function childHandle(pid: number, parent: number): ProcessHandle | undefined {
  const handle = ProcessHandle.open(pid)
  if (handle && stat(pid)?.parent === parent && handle.alive()) return handle
  handle?.close()
  return undefined
}

/**
 * A stand-in browser: a process group leader with an untagged helper child, like MiniBrowser's
 * tree. The leader is spawned in the constructor. `cleanups()` stops the leader before reading
 * its children, so it holds every helper even when `ready()` never ran, and each step runs on
 * its own.
 */
class FakeBrowser {
  readonly leader: ReturnType<typeof Bun.spawn>
  readonly helperFile: string
  #helpers: ProcessHandle[] = []
  constructor(
    root: string,
    readonly tree: LaunchedBrowserProcesses,
    /** Leader code that runs once the helper's PID is written. */
    then = "",
    /** The helper's code. */
    helperCode = idle,
  ) {
    this.helperFile = join(root, "helper")
    const script = `const env = { ...process.env };
delete env.WAFFLE_BROWSER_PROCESS;
const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(helperCode)}], { env, stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(this.helperFile)}, String(helper.pid));
${idle};
${then}`
    this.leader = Bun.spawn([process.execPath, "-e", script], {
      env: tree.options("webkit", {}).env,
      detached: true,
      stdout: "ignore",
      stderr: "inherit",
    })
  }
  /** Holds the helper, records the tree as a launch does, and returns the helper's PID. */
  async ready(): Promise<number> {
    const pid = Number(await waitForFile(this.helperFile))
    const helper = childHandle(pid, this.leader.pid)
    if (!helper) throw new Error(`helper ${pid} is not the fake browser's child`)
    this.#helpers.push(helper)
    this.tree.record()
    return pid
  }
  get exited(): boolean {
    return this.leader.exitCode !== null || this.leader.signalCode !== null
  }
  helperRunning(): boolean {
    return this.#helpers.some((helper) => !helper.exited())
  }
  /** Holds the leader's current children; its PID is ours until Bun reaps it. */
  #holdChildren(): void {
    if (this.exited) return
    const held = new Set(this.#helpers.map((helper) => helper.pid))
    for (const pid of childrenOf(this.leader.pid).filter((child) => !held.has(child))) {
      const helper = childHandle(pid, this.leader.pid)
      if (helper) this.#helpers.push(helper)
    }
  }
  #killHelpers(): void {
    for (const helper of this.#helpers) helper.signal(9)
  }
  #release(): void {
    for (const helper of this.#helpers) helper.close()
    this.#helpers = []
  }
  /** Independent cleanup steps: a stopped leader cannot start another helper meanwhile. */
  cleanups(): (() => unknown)[] {
    return [
      () => this.leader.kill("SIGSTOP"),
      () => this.#holdChildren(),
      () => this.#killHelpers(),
      () => this.leader.kill("SIGKILL"),
      () => eventually(() => this.exited && !this.helperRunning(), "fake browser did not stop"),
      () => this.#release(),
    ]
  }
  async stop(): Promise<void> {
    const errors = await runAll(this.cleanups())
    if (errors.length) throw errors[0]
  }
}

/** A tagged, detached stand-in for a launched browser. */
async function standInBrowser(
  env: Record<string, string | undefined> | undefined,
  children: ReturnType<typeof Bun.spawn>[],
): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", idle], {
    env,
    detached: true,
    stdout: "ignore",
    stderr: "ignore",
  })
  children.push(child)
  await eventually(() => alive(child.pid), "the stand-in browser did not start")
  return "launched browser"
}
function killAll(children: readonly ReturnType<typeof Bun.spawn>[]): void {
  for (const child of children) child.kill("SIGKILL")
}

const never = <T = void>(): Promise<T> => new Promise<T>(() => {})
const noExitWatch = (): GroupExit => {
  throw new Error("This tree's leader is never gone")
}
function hungOwner(processes?: BrowserProcessTree): BrowserResourceOwner {
  return { creation: Promise.resolve({ close: never }), processes, stopped: false }
}
function closingOwner(closed: { value: boolean }): BrowserResourceOwner {
  const close = async (): Promise<void> => {
    closed.value = true
  }
  return { creation: Promise.resolve({ close }), stopped: false }
}
const noContexts = (): Set<BrowserResourceOwner> => new Set<BrowserResourceOwner>()
const released = (pids: number[], remaining: number[] = []): Signalled => ({
  pids,
  remaining: async () => remaining,
  release: () => {},
})

/**
 * A tracker whose exit watch, on its first scan, has the helper fork a child into the group and
 * exit before the scan's liveness checks run.
 */
class ForkOnFirstScan extends LaunchedBrowserProcesses {
  scans = 0
  /** The forked child, held from the moment its PID is known. */
  child: ProcessHandle | undefined
  /** The helper that forks; the first scan is released only once it has exited. */
  helper: ProcessHandle | undefined
  constructor(private readonly files: { go: string; child: string }) {
    super()
  }
  /** The first scan's fork, while it may still be acquiring the child; cleanup joins it. */
  forking: Promise<void> | undefined
  protected override async scanned(): Promise<void> {
    this.scans++
    if (this.scans !== 1) return
    this.forking = this.fork()
    await this.forking
  }
  /** Bounded: each wait is capped by the fixture's own bound. */
  private async fork(): Promise<void> {
    await Bun.write(this.files.go, "fork")
    this.child = ProcessHandle.open(Number(await waitForFile(this.files.child)))
    const helper = this.helper
    if (!helper) throw new Error("ForkOnFirstScan needs the helper's handle")
    await eventually(() => helper.exited(), "the forking helper did not exit")
  }
}
/** Helper code: once `go` exists, start a child that runs until `stop` exists, then exit. */
function forkingHelper(files: { go: string; child: string; stop: string }): string {
  const child = `setInterval(async () => { if (await Bun.file(${JSON.stringify(files.stop)}).exists()) process.exit(0); }, 10);`
  return `const timer = setInterval(async () => {
  if (!(await Bun.file(${JSON.stringify(files.go)}).exists())) return;
  clearInterval(timer);
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(child)}], { stdout: "ignore", stderr: "ignore" });
  child.unref();
  await Bun.write(${JSON.stringify(files.child)}, String(child.pid));
  process.exit(0);
}, 10);`
}

/** A tracker whose listing runs a test hook instead of `ps`. */
class ListingHook extends LaunchedBrowserProcesses {
  constructor(private readonly listing: () => Promise<string>) {
    super()
  }
  override describe(): Promise<string> {
    return this.listing()
  }
}

describe("browser close escalation", () => {
  let errors: ReturnType<typeof spyOn<Console, "error">>
  let root = ""
  beforeEach(() => {
    errors = spyOn(console, "error").mockImplementation(() => {})
    root = mkdtempSync(join(tmpdir(), "wclose-"))
  })
  afterEach(() => {
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })
  const printed = (): string => errors.mock.calls.map((call) => call.join(" ")).join("\n")

  linuxTest(
    "a browser whose close never settles is killed and teardown goes on",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        const helper = await fake.ready()
        expect((await fake.tree.members()).toSorted()).toEqual([fake.leader.pid, helper].toSorted())
        const laterClosed = { value: false }
        const hung = hungOwner(fake.tree)
        const browsers = new Set([hung, closingOwner(laterClosed)])
        expect(await closeBrowserResources(noContexts(), browsers, 200)).toEqual([])
        expect([hung.stopped, laterClosed.value, browsers.size]).toEqual([true, true, 0])
        expect(fake.helperRunning()).toBe(false)
        expect(await fake.tree.members()).toEqual([])
        const output = printed()
        expect(output).toContain("did not settle during teardown; its processes:")
        expect(output).toMatch(/PID +PPID +PGID +STAT +WCHAN/)
        expect(output).toContain("SIGKILL stopped ")
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a context and its browser that both hang are killed once, and the browser is not signalled",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        await fake.ready()
        const context = hungOwner(fake.tree)
        const browser = hungOwner(fake.tree)
        const failures = await closeBrowserResources(new Set([context]), new Set([browser]), 200)
        expect(failures).toEqual([])
        expect([context.stopped, browser.stopped]).toEqual([true, true])
        expect(printed()).toContain("its processes had already exited, so none was signalled")
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a browser that exits during the listing is not signalled",
    async () => {
      // The listing needs the fake that the tree below starts.
      const started: { fake?: FakeBrowser } = {}
      const tree = new ListingHook(async () => {
        await started.fake?.stop()
        return "listing taken after the browser exited"
      })
      const fake = new FakeBrowser(root, tree)
      started.fake = fake
      await guarded(async () => {
        await fake.ready()
        const owner = hungOwner(tree)
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
        expect(owner.stopped).toBe(true)
        expect(printed()).toContain("SIGKILL stopped nothing; they exited during the listing")
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a helper that forks during an inventory and exits keeps the wait open until the fork exits",
    async () => {
      const files = {
        go: join(root, "go"),
        child: join(root, "child"),
        stop: join(root, "stop"),
      }
      const tree = new ForkOnFirstScan(files)
      const fake = new FakeBrowser(root, tree, "", forkingHelper(files))
      const cancel = new AbortController()
      const keptPolling = (): boolean => tree.scans >= 4
      // Every step runs even when the body fails early: the wait ends, the fork is told to stop
      // and is killed through its handle, and the helpers go with the fake browser.
      const cleanups: (() => unknown)[] = [
        () => cancel.abort("test cleanup"),
        () => Bun.write(files.stop, "stop"),
        // A scan still acquiring the child would open its handle after this cleanup ran.
        () => tree.forking?.catch(caught),
        () => tree.child?.signal(9),
        () => tree.child?.close(),
        () => tree.helper?.close(),
      ]
      await guarded(async () => {
        const helper = await fake.ready()
        tree.helper = ProcessHandle.open(helper)
        fake.leader.kill("SIGKILL")
        await fake.leader.exited
        const owner = hungOwner(tree)
        const stopping = stopBrowserResource(new Set([owner]), owner, 200, {
          graceMs: 15_000,
          signal: cancel.signal,
        })
        await eventually(keptPolling, "the exit watch did not keep polling")
        const child = tree.child
        if (!child) throw new Error("the helper did not fork")
        expect(alive(helper)).toBe(false)
        expect(child.exited()).toBe(false)
        // The helper exited during the first round, after that round's scan; its fork is alive.
        expect(owner.stopped).toBe(false)
        await Bun.write(files.stop, "stop")
        await stopping
        expect(owner.stopped).toBe(true)
        expect(child.exited()).toBe(true)
        expect(printed()).toContain("its group emptied without a signal")
      }, cleanups.concat(fake.cleanups()))
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a browser whose leader exited is not signalled, and teardown fails while its helper lives",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        const helper = await fake.ready()
        fake.leader.kill("SIGKILL")
        await fake.leader.exited
        const owner = hungOwner(fake.tree)
        const failures = await closeBrowserResources(noContexts(), new Set([owner]), 200, {
          graceMs: 200,
        })
        expect(failures).toHaveLength(1)
        const failure = failures[0] as Error
        expect(failure.message).toContain("Process browser orphans did not exit within 200 ms")
        expect(failure.message).toContain(`cannot be proven to be the browser's`)
        expect(String(failure.cause)).toContain("did not settle during teardown")
        expect(owner.stopped).toBe(false)
        expect(alive(helper)).toBe(true)
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a browser whose main thread exited while another thread runs is killed, not taken as exited",
    async () => {
      // The main thread exits only after the test recorded the tree, as a launch would.
      const go = join(root, "go")
      const exitMainThread = `import { dlopen, FFIType } from "bun:ffi";
while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(10);
dlopen("libc.so.6", { pthread_exit: { args: [FFIType.ptr], returns: FFIType.void } }).symbols.pthread_exit(null);`
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses(), exitMainThread)
      const leader = ProcessHandle.open(fake.leader.pid)
      const mainThreadExited = (): boolean => stat(fake.leader.pid)?.state === "Z"
      await guarded(
        async () => {
          await fake.ready()
          await Bun.write(go, "")
          // The main thread is a zombie while Bun's other threads keep the process running.
          await eventually(mainThreadExited, "the main thread did not exit")
          expect(leader?.exited()).toBe(false)
          // The exited main thread alone reads as in exit; the process, whose threads still run,
          // does not, so an orphan wait never extends for it.
          const pid = fake.leader.pid
          const status = readFileSync(`/proc/${pid}/status`, "latin1")
          const main = readFileSync(`/proc/${pid}/task/${pid}/stat`, "latin1")
          expect([inExit(status, [main]), inExit(status, threadStats(pid))]).toEqual([true, false])
          const owner = hungOwner(fake.tree)
          expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
          expect(owner.stopped).toBe(true)
          expect(leader?.exited()).toBe(true)
          expect(fake.helperRunning()).toBe(false)
          expect(printed()).toContain(`SIGKILL stopped ${fake.leader.pid}`)
        },
        fake.cleanups().concat(() => leader?.close()),
      )
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a member lookup that fails closes the pidfds the scan already opened",
    async () => {
      const second = `Bun.spawn([process.execPath, "-e", ${JSON.stringify(idle)}], { env, stdout: "ignore", stderr: "ignore" });`
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses(), second)
      const opened: ProcessHandle[] = []
      const open = ProcessHandle.open.bind(ProcessHandle)
      const twoHelpers = (): boolean => childrenOf(fake.leader.pid).length === 2
      const failing = (helper: number) => (pid: number) => {
        if (pid !== fake.leader.pid && pid !== helper) throw new Error(`injected open failure`)
        const handle = open(pid)
        if (handle) opened.push(handle)
        return handle
      }
      await guarded(async () => {
        const helper = await fake.ready()
        await eventually(twoHelpers, "the second helper did not start")
        const leader = await leaderAt(fake.leader.pid)
        if (!leader) throw new Error("the fake browser does not lead its group")
        const spy = spyOn(ProcessHandle, "open").mockImplementation(failing(helper))
        const failure = await signalGroup(leader, "SIGKILL").catch(caught)
        spy.mockRestore()
        expect(String(failure)).toContain("injected open failure")
        expect(opened.map(pidOf).toSorted()).toEqual([fake.leader.pid, helper].toSorted())
        // A closed handle reports ESRCH; both processes are still running, unsignalled.
        expect(opened.map(probe)).toEqual([ESRCH, ESRCH])
        expect([alive(fake.leader.pid), alive(helper)]).toEqual([true, true])
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest(
    "a fake browser whose readiness fails still has its helper stopped",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      const helper = { pid: 0 }
      const failure = await guarded(async () => {
        helper.pid = Number(await waitForFile(fake.helperFile))
        throw new Error("injected readiness failure")
      }, fake.cleanups()).catch((error: unknown) => error)
      expect(String(failure)).toContain("injected readiness failure")
      expect(helper.pid).toBeGreaterThan(0)
      expect(alive(helper.pid)).toBe(false)
    },
    SUBPROCESS_TEST_MS,
  )

  test("an inventory that never finishes fails teardown without a signal", async () => {
    let killed = false
    const owner = hungOwner({
      recorded: true,
      members: never<number[]>,
      kill: async () => {
        killed = true
        return released([])
      },
      describe: async () => "",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser process inventory did not finish within")
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect([killed, owner.stopped]).toEqual([false, false])
  }, 15_000)

  linuxTest("a recording failure keeps the launched browser and reports the error", async () => {
    const open = spyOn(ProcessHandle, "open").mockImplementation(() => {
      throw new Error("pidfd_open(1) failed: errno 24")
    })
    const children: ReturnType<typeof Bun.spawn>[] = []
    const launch = (options: { env?: Record<string, string | undefined> }) =>
      standInBrowser(options.env, children)
    await guarded(async () => {
      const { creation, processes } = launchTracked("webkit", {}, launch)
      expect(await creation).toBe("launched browser")
      expect(processes.recorded).toBe(false)
      expect(String(processes.recordError)).toContain("errno 24")
    }, [() => open.mockRestore(), () => killAll(children)])
  })

  linuxTest(
    "a listing that never finishes does not hold back the kill",
    async () => {
      const fake = new FakeBrowser(root, new ListingHook(never<string>))
      await guarded(async () => {
        await fake.ready()
        const owner = hungOwner(fake.tree)
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
        expect(fake.helperRunning()).toBe(false)
        expect(printed()).toContain("process listing did not finish within")
      }, fake.cleanups())
    },
    SUBPROCESS_TEST_MS,
  )

  linuxTest("a ps that never exits is killed and abandoned at its deadline", async () => {
    let pid = 0
    const listing = await describeProcesses([process.pid], {
      deadlineMs: 200,
      command: ["bash", "-c", 'trap "" TERM; exec sleep 60', "ps"],
      spawned: (spawned) => {
        pid = spawned
      },
    })
    expect(listing).toContain("ps did not finish within 200 ms")
    expect(pid).toBeGreaterThan(0)
    await eventually(() => !alive(pid), "the abandoned ps was not killed")
  })

  linuxTest("only our tagged child that leads its own group is recorded", async () => {
    const tree = new LaunchedBrowserProcesses()
    const env = tree.options("webkit", {}).env
    const quiet = { stdout: "ignore", stderr: "ignore" } as const
    const untagged = Bun.spawn([process.execPath, "-e", idle], { detached: true, ...quiet })
    const ungrouped = Bun.spawn([process.execPath, "-e", idle], { env, ...quiet })
    const started = (): boolean => alive(untagged.pid) && alive(ungrouped.pid)
    await guarded(async () => {
      await eventually(started, "children started")
      tree.record()
      expect([tree.recorded, tree.recordError]).toEqual([false, undefined])
    }, [() => untagged.kill("SIGKILL"), () => ungrouped.kill("SIGKILL")])
  })

  test("a hung close with no recorded processes still fails teardown", async () => {
    const owner = hungOwner()
    const failures = await closeBrowserResources(noContexts(), new Set([owner]), 50)
    expect(failures).toHaveLength(1)
    expect(String(failures[0])).toContain(
      "Process browser resource closure did not settle during teardown",
    )
    expect(owner.stopped).toBe(false)
  })

  test("a failed recording is reported with the hang", async () => {
    const owner = hungOwner({
      recorded: false,
      recordError: new Error("pidfd_open unavailable"),
      members: async () => [],
      kill: async () => released([]),
      describe: async () => "",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("did not settle during teardown")
    expect(printed()).toContain("recording its processes failed: Error: pidfd_open unavailable")
  })

  test("a process that outlives SIGKILL fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: async () => [process.pid],
      kill: async () => released([process.pid], [process.pid]),
      describe: async () => "survivor",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain(`Process browser processes outlived SIGKILL: ${process.pid}`)
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect(owner.stopped).toBe(false)
  }, 15_000)

  /**
   * A process table whose leader is gone, leaving orphan 4242 in its group. Each exit-watch poll
   * returns the next of `rounds`, repeating the last; `inExit` lists the processes already in exit.
   */
  function orphanTree(
    rounds: readonly (() => Promise<GroupExitRound>)[],
    { listing, inExit = [] }: { listing?: () => Promise<string>; inExit?: readonly number[] } = {},
  ) {
    let polls = 0
    let signals = 0
    let exitReads = 0
    let inFlight = 0
    let overlapped = false
    const orphan = 4242
    const tree: BrowserProcessTree = {
      recorded: true,
      members: async () => [orphan],
      kill: async () => {
        signals++
        throw new UnprovenGroupError(4200, [orphan])
      },
      describe: async (pids) =>
        listing
          ? listing()
          : `    PID    PPID    PGID STAT WCHAN    ELAPSED COMMAND\n  ${pids.join(",")}       1    4200 ILl  do_exit       12 WPEWebProcess`,
      exitWatch: () => ({
        poll: async () => {
          const round = rounds[Math.min(polls, rounds.length - 1)]
          polls++
          if (!round) throw new Error("orphanTree needs a round")
          overlapped ||= inFlight > 0
          inFlight++
          try {
            return await round()
          } finally {
            inFlight--
          }
        },
      }),
      exiting: async (pids) => {
        exitReads++
        return pids.filter((pid) => inExit.includes(pid))
      },
    }
    return {
      tree,
      signals: () => signals,
      polls: () => polls,
      exitReads: () => exitReads,
      overlapped: () => overlapped,
    }
  }
  const running = async (): Promise<GroupExitRound> => ({ running: [4242], settled: false })
  /** The round after the last member left: empty, but only the next one settles. */
  const emptied = async (): Promise<GroupExitRound> => ({ running: [], settled: false })
  const settled = async (): Promise<GroupExitRound> => ({ running: [], settled: true })
  /** Repeats `round` until `ms` from now, then steps through `after`, repeating its last. */
  const until = (
    ms: number,
    round: () => Promise<GroupExitRound>,
    after: readonly (() => Promise<GroupExitRound>)[],
  ) => {
    const end = performance.now() + ms
    let step = 0
    return () => {
      if (performance.now() < end) return round()
      const next = after[Math.min(step++, after.length - 1)]
      if (!next) throw new Error("until needs a round after")
      return next()
    }
  }
  const orphanFailure = (tree: BrowserProcessTree, wait: OrphanWait) => {
    const owner = hungOwner(tree)
    const failure = stopBrowserResource(new Set([owner]), owner, 50, wait).then(
      () => new Error("teardown did not fail"),
      (error: unknown) => error as Error,
    )
    return { owner, failure }
  }
  test("an orphan group that empties within the grace confirms teardown unsignalled", async () => {
    const { tree, signals, exitReads } = orphanTree([running, running, emptied, settled])
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 5000 })
    expect(owner.stopped).toBe(true)
    expect([signals(), exitReads()]).toEqual([1, 0])
    expect(printed()).toContain("its group emptied without a signal (4242 were left)")
  })
  test("an orphan still running past the grace fails teardown with its listing", async () => {
    const { tree, signals, exitReads } = orphanTree([running])
    const { owner, failure } = orphanFailure(tree, { graceMs: 300, exitingMs: 60_000 })
    const error = await failure
    const message = error.message
    expect(String(error.cause)).toContain("did not settle during teardown")
    expect(message).toContain("Process browser orphans did not exit within 300 ms")
    expect(message).toContain("Browser leader 4200 is gone, so processes 4242")
    expect(message).toContain("4242       1    4200 ILl  do_exit")
    expect([owner.stopped, signals(), exitReads()]).toEqual([false, 1, 1])
  })
  test("an orphan already in exit when the grace ends gets until the exit cap to finish", async () => {
    // The last member leaves after the grace: one empty round, then the settled one.
    const { tree, signals, polls, exitReads } = orphanTree(
      [until(600, running, [emptied, settled])],
      { inExit: [4242] },
    )
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 100, exitingMs: 10_000 })
    expect([owner.stopped, signals(), exitReads()]).toEqual([true, 1, 1])
    expect(polls()).toBeGreaterThan(2)
    expect(printed()).toContain("4242 are already exiting after the 100 ms grace")
    expect(printed()).toContain("its group emptied without a signal (4242 were left)")
  })
  test("an orphan that stays in exit past the exit cap still fails teardown", async () => {
    const { tree } = orphanTree([running], { inExit: [4242] })
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 400 })
    const message = (await failure).message
    expect(message).toContain("Process browser orphans did not finish exiting within 400 ms")
    expect(message).toContain("still running: 4242")
    expect(owner.stopped).toBe(false)
  })
  test("one orphan not in exit when the grace ends gets no extension", async () => {
    const both = async (): Promise<GroupExitRound> => ({ running: [4242, 4343], settled: false })
    const { tree, exitReads } = orphanTree([both], { inExit: [4242] })
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 60_000 })
    const message = (await failure).message
    expect(message).toContain("Process browser orphans did not exit within 100 ms")
    expect(message).toContain("still running: 4242, 4343")
    expect([owner.stopped, exitReads()]).toEqual([false, 1])
  })
  test("the caller's deadline caps the exit wait", async () => {
    const { tree } = orphanTree([running], { inExit: [4242] })
    const deadline = performance.now() + 2000
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 60_000, deadline })
    const message = (await failure).message
    const waited = Number(/did not finish exiting within (\d+) ms/.exec(message)?.[1])
    expect(waited).toBeGreaterThan(100)
    expect(waited).toBeLessThanOrEqual(2000)
    expect(owner.stopped).toBe(false)
  })
  test("a fence set after the stop began still caps its exit wait", async () => {
    // A cleanup that starts while an earlier stop is already waiting sets its fence later.
    const { tree } = orphanTree([running], { inExit: [4242] })
    let fence = Infinity
    const wait = fencedOrphanWait(() => fence, { graceMs: 100, exitingMs: 60_000 })
    const { owner, failure } = orphanFailure(tree, wait)
    await Bun.sleep(150)
    fence = performance.now() + 2000
    const message = (await failure).message
    const waited = Number(/did not finish exiting within (\d+) ms/.exec(message)?.[1])
    expect(waited).toBeGreaterThan(100)
    expect(waited).toBeLessThan(60_000)
    expect(owner.stopped).toBe(false)
  }, 15_000)
  test("a poll still running when the grace ends is the exit wait's first round", async () => {
    // The watch's quiet rounds prove the group empty only when its polls do not overlap.
    const slow = async (): Promise<GroupExitRound> => {
      await Bun.sleep(300)
      return { running: [4242], settled: false }
    }
    const { tree, polls, overlapped } = orphanTree([slow, emptied, settled], { inExit: [4242] })
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 100, exitingMs: 10_000 })
    expect([owner.stopped, overlapped(), polls()]).toEqual([true, false, 3])
  })
  test("in exit means a core dump, or every thread inside do_exit or gone", () => {
    const task = (state: string, flags: number) =>
      `4242 (WPEWebProcess) ${state} 1 4200 4200 0 -1 ${flags} 0 0 0 0 0 0 0 0 20 0 3 0 12345`
    const PF_EXITING = 0x4
    const PF_POSTCOREDUMP = 0x8
    const PF_FORKNOEXEC = 0x40
    const dumping = "Name:\tWPEWebProcess\nCoreDumping:\t1\n"
    const live = "Name:\tWPEWebProcess\nCoreDumping:\t0\n"
    expect(inExit(dumping, [task("I", PF_FORKNOEXEC), task("D", PF_FORKNOEXEC)])).toBe(true)
    // Threads waiting for a core dump sleep in do_exit with PF_POSTCOREDUMP, before PF_EXITING.
    expect(inExit(live, [task("I", PF_POSTCOREDUMP), task("Z", PF_EXITING)])).toBe(true)
    expect(inExit(live, [task("Z", PF_EXITING), task("I", PF_EXITING)])).toBe(true)
    // A thread whose stat could not be read has exited.
    expect(inExit(live, [undefined, task("I", PF_EXITING)])).toBe(true)
    expect(inExit(live, [])).toBe(true)
    expect(inExit(live, [task("Z", PF_EXITING), task("S", PF_FORKNOEXEC)])).toBe(false)
    expect(inExit(live, [task("S", PF_FORKNOEXEC)])).toBe(false)
  })
  linuxTest("a running process is not in exit and a vanished one is", async () => {
    // Above the largest pid_max, so no process has it.
    const gone = 2 ** 22 + 1
    expect(await new LaunchedBrowserProcesses().exiting([process.pid, gone])).toEqual([gone])
  })
  test("the grace is a deadline: a pause past it cannot reach a later settled round", async () => {
    // The first round still runs; the poll pause is longer than the grace, so the settled second
    // round can only be read after the deadline.
    const { tree, polls } = orphanTree([running, settled])
    const owner = hungOwner(tree)
    const failure = await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 25 }).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser orphans did not exit within 25 ms")
    expect([owner.stopped, polls()]).toEqual([false, 1])
  })
  test("the grace also bounds an inventory that never finishes", async () => {
    const { tree } = orphanTree([never<GroupExitRound>])
    const owner = hungOwner(tree)
    const failure = await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 50 }).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser orphans did not exit within 50 ms")
    expect(owner.stopped).toBe(false)
  })
  test("the caller's signal ends the orphan wait long before its grace", async () => {
    // A listing that never finishes must not hold a cancelled teardown either.
    const { tree } = orphanTree([running], { listing: never<string> })
    const owner = hungOwner(tree)
    const cancel = new AbortController()
    const stopping = stopBrowserResource(new Set([owner]), owner, 50, {
      graceMs: 600_000,
      signal: cancel.signal,
    }).catch((error: unknown) => error)
    await Bun.sleep(100)
    cancel.abort("caller deadline")
    const failure = await stopping
    expect(String(failure)).toContain(
      "Process browser orphan wait was cancelled before its 600000 ms grace ended",
    )
    expect(String(failure)).toContain("still running: 4242")
    expect(String(failure)).toContain("process listing skipped: teardown was cancelled")
    expect(owner.stopped).toBe(false)
  }, 15_000)

  test("a failed signal fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: async () => [process.pid],
      kill: async () => {
        throw new Error("Cannot send SIGKILL to 1: errno 1")
      },
      describe: async () => "unsignalable",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser SIGKILL failed: Cannot send SIGKILL")
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect(owner.stopped).toBe(false)
  })
})

for (const [name, engine] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const)
  linuxTest.skipIf(!existsSync(engine.executablePath()))(
    `a ${name} launch records the browser's whole process group`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wclose-"))
      const { creation, processes } = launchTracked(
        name,
        { headless: true, env: { ...process.env, TMPDIR: root } },
        (options) => engine.launchPersistentContext(join(root, "profile"), options),
      )
      await guarded(async () => {
        const context = await creation
        await navigateTestPage(await context.newPage(), "about:blank")
        expect(processes.recorded).toBe(true)
        expect((await processes.members()).length).toBeGreaterThan(1)
        await confirmGone(await processes.kill(), "browser processes outlived SIGKILL")
        expect(await processes.members()).toEqual([])
      }, [
        // Only processes still proven to be this browser's are signalled; none remain on success.
        async () => confirmGone(await processes.kill(), "browser processes outlived SIGKILL"),
        // Playwright rejects a close after the browser was killed; it must still settle.
        () =>
          settledWithin(
            creation.then((context) => context.close()),
            "context close",
          ),
        () => rmSync(root, { recursive: true, force: true }),
      ])
    },
    SUBPROCESS_TEST_MS,
  )

for (const [name, engine] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const)
  linuxTest.skipIf(!existsSync(engine.executablePath()))(
    `a ${name} launch never calls the host's session bus`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wclose-"))
      // A bus that accepts connections and never answers: a browser that called it would wait for
      // its replies until the test's cap.
      let connections = 0
      const bus = Bun.listen({
        unix: join(root, "bus"),
        socket: {
          open: () => {
            connections++
          },
          data: () => {},
        },
      })
      const { creation, processes } = launchTracked(
        name,
        {
          headless: true,
          env: { ...process.env, TMPDIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus.unix}` },
        },
        (options) => engine.launchPersistentContext(join(root, "profile"), options),
      )
      await guarded(async () => {
        const context = await creation
        await navigateTestPage(await context.newPage(), "about:blank")
        expect(connections).toBe(0)
        await confirmGone(await processes.kill(), "browser processes outlived SIGKILL")
      }, [
        async () => confirmGone(await processes.kill(), "browser processes outlived SIGKILL"),
        () =>
          settledWithin(
            creation.then((context) => context.close()),
            "context close",
          ),
        () => bus.stop(true),
        () => rmSync(root, { recursive: true, force: true }),
      ])
    },
    SUBPROCESS_TEST_MS,
  )

/** Direct children of this process: Playwright starts each browser as one. */
function children(): number[] {
  const text = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8")
  return text.split(" ").filter(Boolean).map(Number)
}

linuxTest.skipIf(!existsSync(webkit.executablePath()))(
  "a WebKit whose close hangs is killed and the runner's teardown completes",
  async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {})
    const root = mkdtempSync(join(tmpdir(), "wclose-"))
    const lifecycle = new BrowserRunnerLifecycle(60_000, 1000, undefined, "caller")
    let leader: BrowserLeader | undefined
    await guarded(async () => {
      await lifecycle.init(root)
      const before = new Set(children())
      const context = await lifecycle.persistent(
        "webkit",
        await lifecycle.directory(lifecycle.scratch, "profile-"),
      )
      await navigateTestPage(await context.newPage(), "about:blank")
      const launched = children().filter((pid) => !before.has(pid))
      expect(launched).toHaveLength(1)
      leader = await leaderAt(launched[0]!)
      if (!leader) throw new Error(`${launched[0]} does not lead its own process group`)
      // A stopped MiniBrowser tree never answers Playwright's graceful close.
      const stopped = await signalGroup(leader, "SIGSTOP")
      stopped.release()
      expect(stopped.pids.length).toBeGreaterThan(1)
      await lifecycle.close()
      const output = errors.mock.calls.map((call) => call.join(" ")).join("\n")
      expect(output).toContain("did not settle during teardown; its processes:")
      expect(output).toContain("MiniBrowser")
      expect(output).toContain("SIGKILL stopped ")
      expect(await liveInGroup(leader.pid)).toEqual([])
    }, [
      // Only processes still proven to be this browser's are signalled; none remain on success.
      async () =>
        leader && confirmGone(await signalGroup(leader, "SIGKILL"), "WebKit outlived SIGKILL"),
      () => settledWithin(lifecycle.close(), "runner teardown"),
      () => errors.mockRestore(),
      () => rmSync(root, { recursive: true, force: true }),
    ])
  },
  SUBPROCESS_TEST_MS,
)
