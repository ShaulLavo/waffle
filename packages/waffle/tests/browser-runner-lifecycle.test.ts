import { swiftShaderArgs } from "./gpu-browser-qualification.js"
import { expect, jest, setDefaultTimeout, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import * as fsPromises from "node:fs/promises"
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { NO_SESSION_BUS } from "../testing/browser-session-bus.ts"
import {
  BROWSER_TMPDIR_MAX_BYTES,
  defaultScratchRoot,
  RUNNER_TMPDIR_LAYOUT,
  scratchParent,
  scratchTemplate,
  SHORT_TEMPORARY_DIRECTORY,
  SUITE_TMPDIR_LAYOUT,
} from "../testing/browser-tmpdir.ts"
import {
  engines,
  BrowserRunnerLifecycle,
  SCRATCH_ROOT_MAX_BYTES,
} from "../testing/browser-runner-lifecycle.ts"
import { browserLaunchTimeoutMs } from "../testing/browser-timeouts.ts"
import type { BrowserResourceOwner } from "../testing/process-recycling-browser-runner-control.ts"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test("cleanup aggregation retains all original failures and nested causes in ordinary JSON", async () => {
  const contextFailure = new Error("context failed", {
    cause: new Error("context cause"),
  })
  const browserFailure = new AggregateError(
    [new Error("browser child", { cause: new Error("browser cause") })],
    "browser failed",
    { cause: { code: "TRANSPORT_CLOSED" } },
  )
  const lifecycle = new BrowserRunnerLifecycle(60000, 50, undefined, "caller")
  const ledger = lifecycle as unknown as {
    contexts: Set<BrowserResourceOwner>
    browsers: Set<BrowserResourceOwner>
  }
  ledger.contexts.add({
    creation: Promise.resolve({ close: () => Promise.reject(contextFailure) }),
    stopped: false,
  })
  ledger.browsers.add({
    creation: Promise.resolve({ close: () => Promise.reject(browserFailure) }),
    stopped: false,
  })
  const failure: unknown = await lifecycle.close().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  if (!(failure instanceof AggregateError)) throw new Error("Expected cleanup aggregation")
  expect(failure.errors).toEqual([contextFailure, browserFailure])
  expect(failure.errors[0]).toBe(contextFailure)
  expect(failure.errors[1]).toBe(browserFailure)
  expect(JSON.parse(JSON.stringify(failure))).toMatchObject({
    name: "AggregateError",
    message: "Browser runner cleanup failed",
    stack: expect.any(String),
    errors: [
      { message: "context failed", cause: { message: "context cause" } },
      {
        message: "browser failed",
        cause: { code: "TRANSPORT_CLOSED" },
        errors: [{ message: "browser child", cause: { message: "browser cause" } }],
      },
    ],
  })
})
for (const phase of ["creation", "closure"] as const)
  test(`persistent ${phase} timeout cannot erase independent ownership`, async () => {
    const root = await mkdtemp(resolve(tmpdir(), "vfs-owner-"))
    const profile = resolve(root, "profile")
    await mkdir(profile)
    const lifecycle = new BrowserRunnerLifecycle(60000, 5)
    // Deliberately fault-inject the ownership ledger, with no actual browser or
    // enclosing Browser. An initially empty browser set is not shutdown evidence.
    const ledger = lifecycle as unknown as {
      contexts: Set<BrowserResourceOwner>
      directories: Set<Promise<string>>
    }
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const resource = {
      close: () => (phase === "closure" ? gate : Promise.resolve()),
      browser: () => null,
    }
    const creation = phase === "creation" ? gate.then(() => resource) : Promise.resolve(resource)
    const owner: BrowserResourceOwner = { creation, stopped: false }
    ledger.contexts.add(owner)
    ledger.directories.add(Promise.resolve(profile))
    try {
      await expect(lifecycle.close()).rejects.toThrow("cleanup failed")
      expect(ledger.contexts.has(owner)).toBe(true)
      expect((await stat(profile)).isDirectory()).toBe(true)
    } finally {
      finish()
      await creation
      await gate
      // Late closure is still attached to the original owner, not abandoned.
      await nextTurn()
      expect(owner.stopped).toBe(true)
      await rm(root, { recursive: true, force: true })
    }
  })

test("ordinary browser closure failure is not a controller interruption", async () => {
  const lifecycle = new BrowserRunnerLifecycle(60000, 5)
  const context = {
    close: () => Promise.reject(new Error("Target page, context or browser has been closed")),
    browser: () => null,
  }
  const owner = { creation: Promise.resolve(context), stopped: false }
  ;(lifecycle as unknown as { contexts: Set<BrowserResourceOwner> }).contexts.add(owner)
  await expect(
    lifecycle.closeContext(context as unknown as Parameters<typeof lifecycle.closeContext>[0]),
  ).rejects.toThrow("has been closed")
  expect(lifecycle.controllerInterrupted).toBe(false)
  await expect(lifecycle.close()).rejects.toThrow("cleanup failed")
})

test("controller deadline marks interruption before closing owned resources", () => {
  const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
    const lifecycle = new BrowserRunnerLifecycle(5);
    (lifecycle as unknown as { contexts: Set<unknown> }).contexts.add({ creation: Promise.resolve({ close: async () => console.log("controller-interrupted=" + lifecycle.controllerInterrupted) }), stopped: false });`
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    timeout: CHILD_LIMIT_MS,
  })
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString()).toContain("controller-interrupted=true")
  expect(result.stderr.toString()).toContain("Browser runner timed out")
})

test.skipIf(process.platform === "win32")(
  "missing Firefox executable leaves the caller's temporary directory intact",
  async () => {
    const root = await mkdtemp(resolve("/tmp", "w-ff-"))
    const callerTmp = resolve(root, "tmp")
    const scratch = resolve(root, "scratch")
    const existingProfile = "playwright_firefoxdev_profile-existing"
    try {
      await mkdir(resolve(callerTmp, existingProfile), { recursive: true })
      const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
      const lifecycle = new BrowserRunnerLifecycle(60_000, undefined, undefined, "caller");
      await lifecycle.init(${JSON.stringify(scratch)});
      try {
        await lifecycle.launch("firefox");
      } catch (error) {
        console.error(String(error));
        process.exitCode = 1;
      } finally {
        await lifecycle.close();
      }`
      const child = Bun.spawn([process.execPath, "--eval", script], {
        env: {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: resolve(root, "empty-cache"),
          TMPDIR: callerTmp,
        },
        stdout: "ignore",
        stderr: "pipe",
        timeout: CHILD_LIMIT_MS,
      })
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect(await readdir(callerTmp)).toEqual([existingProfile])
      expect(await readdir(scratch)).toEqual([])
      expect(exit).toBe(1)
      expect(stderr).toContain("Firefox executable doesn't exist")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  SUBPROCESS_TEST_MS,
)

for (const engine of ["chromium", "firefox", "webkit"] as const) {
  for (const args of [undefined, swiftShaderArgs] as const) {
    test(`persistent ${engine} preserves profile and owned paths with ${args ? "explicit" : "default"} args`, async () => {
      const lifecycle = new BrowserRunnerLifecycle()
      // Placeholders only: the launch is mocked, so neither path is created.
      lifecycle.scratch = resolve(tmpdir(), "gpu-async-launch")
      const exactProfile = resolve(tmpdir(), "exact-profile")
      const launch = spyOn(engines[engine], "launchPersistentContext").mockRejectedValue(
        new Error("launch boundary"),
      )
      try {
        await expect(lifecycle.persistent(engine, exactProfile, args)).rejects.toThrow(
          "launch boundary",
        )
        const options = {
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          headless: true,
          timeout: browserLaunchTimeoutMs,
          artifactsDir: lifecycle.scratch,
          downloadsPath: lifecycle.scratch,
          tracesDir: lifecycle.scratch,
        }
        // Each launch carries its own process tag, so teardown can find the browser's processes,
        // and no session bus.
        const tag = launch.mock.calls[0]?.[1]?.env?.WAFFLE_BROWSER_PROCESS
        expect(tag).toMatch(/^[0-9a-f-]{36}$/)
        const tagSwitch = engine === "chromium" ? [`--waffle-browser-process=${tag}`] : []
        const expectedArgs = Array.from(args ?? []).concat(tagSwitch)
        expect(launch.mock.calls[0]).toEqual([
          exactProfile,
          {
            ...options,
            env: {
              ...process.env,
              WAFFLE_BROWSER_PROCESS: tag,
              DBUS_SESSION_BUS_ADDRESS: NO_SESSION_BUS,
            },
            ...(expectedArgs.length ? { args: expectedArgs } : {}),
          },
        ])
        if (args) expect(launch.mock.calls[0]?.[1]?.args).not.toBe(args)
      } finally {
        await expect(lifecycle.close()).rejects.toThrow("cleanup failed")
        launch.mockRestore()
      }
    })
  }
}

test("embedded ownership leaves signal listeners and both process fences to the caller", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]
  const timer = spyOn(globalThis, "setTimeout")
  const lifecycle = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller")
  try {
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before)
    await lifecycle.close()
    expect(timer.mock.calls.filter((call) => call[1] === 600_000 || call[1] === 60_000)).toEqual([])
  } finally {
    await lifecycle.close()
    timer.mockRestore()
  }
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before)
})

test("standalone lifecycle retains its default execution and cleanup fences", async () => {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  const counts = () => signals.map((signal) => process.listenerCount(signal))
  const before = counts()
  const timer = spyOn(globalThis, "setTimeout")
  const lifecycle = new BrowserRunnerLifecycle()
  try {
    expect(counts()).toEqual(before.map((count) => count + 1))
    await lifecycle.close()
    expect(timer.mock.calls.filter((call) => call[1] === 600_000)).toHaveLength(1)
    expect(timer.mock.calls.filter((call) => call[1] === 60_000)).toHaveLength(1)
  } finally {
    await lifecycle.close()
    timer.mockRestore()
  }
  expect(counts()).toEqual(before)
})

async function fillProfile(profile: string): Promise<void> {
  for (let dir = 0; dir < 10; dir++) {
    const cache = resolve(profile, "Default", `d${dir}`)
    await mkdir(cache, { recursive: true })
    for (let file = 0; file < 100; file++) await writeFile(resolve(cache, `f${file}`), "x")
  }
}
test("the default scratch root keeps a short system temporary directory", () => {
  const sources = { env: {}, temporary: () => "/short-temp", realpath: (path: string) => path }
  expect(defaultScratchRoot("w-", sources)).toBe("/short-temp")
})

test("the default scratch root falls back to /tmp when the system one is too long", () => {
  // The shape of macOS's per-user directory, whose real path is under /private.
  const long = "/var/folders/xx/abcdefghijklmnopqrstuvwxyz012/T"
  const sources = { env: {}, temporary: () => long, realpath: (path: string) => `/private${path}` }
  expect(defaultScratchRoot("w-", sources)).toBe(SHORT_TEMPORARY_DIRECTORY)
  // The budget follows the prefix: a root that fits `w-` can be one byte too long for `wt-`.
  const edge = `/${"e".repeat(SCRATCH_ROOT_MAX_BYTES - 1)}`
  const exact = { env: {}, temporary: () => edge, realpath: (path: string) => path }
  expect(defaultScratchRoot("w-", exact)).toBe(edge)
  expect(defaultScratchRoot("wt-", exact)).toBe(SHORT_TEMPORARY_DIRECTORY)
})

test("the default scratch root never replaces STORAGE_SCRATCH_ROOT", () => {
  const chosen = `/${"c".repeat(80)}`
  const sources = {
    env: { STORAGE_SCRATCH_ROOT: chosen },
    temporary: () => "/short-temp",
    realpath: (path: string) => path,
  }
  expect(defaultScratchRoot("w-", sources)).toBe(chosen)
})

test("a scratch template budgets its parent for the whole layout down to the browser TMPDIR", () => {
  // `/fx-XXXXXX/w-XXXXXX` is 19 bytes, which leaves 29 for the parent.
  const fits = `/${"f".repeat(28)}`
  const over = `/${"o".repeat(29)}`
  const at = (root: string) => ({
    env: {},
    temporary: () => root,
    realpath: (path: string) => path,
  })
  const runner = { layout: RUNNER_TMPDIR_LAYOUT }
  expect(scratchTemplate("fx-", { ...runner, sources: at(fits) })).toBe(`${fits}/fx-`)
  expect(scratchTemplate("fx-", { ...runner, sources: at(over) })).toBe(
    `${SHORT_TEMPORARY_DIRECTORY}/fx-`,
  )
  // Without a layout the directory is the TMPDIR itself, so the same parent fits.
  expect(scratchTemplate("fx-", { sources: at(over) })).toBe(`${over}/fx-`)
  // A caller's own root and STORAGE_SCRATCH_ROOT are used as given.
  expect(scratchTemplate("fx-", { ...runner, root: over, sources: at(fits) })).toBe(`${over}/fx-`)
  const chosen = { ...at(fits), env: { STORAGE_SCRATCH_ROOT: over } }
  expect(scratchTemplate("fx-", { ...runner, sources: chosen })).toBe(`${over}/fx-`)
  // A parent holding the suite layout `/x/w-XXXXXX` (11 bytes) directly may have 37 bytes.
  const suiteFits = `/${"s".repeat(36)}`
  expect(scratchParent(SUITE_TMPDIR_LAYOUT, { sources: at(suiteFits) })).toBe(suiteFits)
  expect(scratchParent(SUITE_TMPDIR_LAYOUT, { sources: at(`${suiteFits}s`) })).toBe(
    SHORT_TEMPORARY_DIRECTORY,
  )
})

/**
 * Runs `body` with the given variables set (or unset, for `undefined`) and restores them after.
 * `SCRATCH` is always cleared: a dispatcher's short TMPDIR equal to it skips the length check.
 */
async function withScratchEnv(
  vars: Readonly<Record<string, string | undefined>>,
  body: () => Promise<void>,
): Promise<void> {
  const names = Object.keys(vars).concat("SCRATCH")
  const previous = new Map(names.map((name) => [name, process.env[name]]))
  const assign = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  assign("SCRATCH", undefined)
  for (const [name, value] of Object.entries(vars)) assign(name, value)
  try {
    await body()
  } finally {
    for (const [name, value] of previous) assign(name, value)
  }
}

/** A directory under `/tmp` whose real path is exactly `bytes` long. */
async function rootOfBytes(base: string, bytes: number): Promise<string> {
  const real = await realpath(base)
  const padding = bytes - Buffer.byteLength(real, "utf8") - 1
  if (padding < 1) throw new Error(`${real} leaves no room for a ${bytes}-byte root`)
  return resolve(real, "x".repeat(padding))
}

test("a scratch root at the budget fits the browser TMPDIR and one byte more does not", async () => {
  const base = await mkdtemp(resolve("/tmp", "w-root-"))
  try {
    await withScratchEnv({}, async () => {
      const fits = new BrowserRunnerLifecycle(60_000)
      try {
        await fits.init(await rootOfBytes(base, SCRATCH_ROOT_MAX_BYTES))
        expect(Buffer.byteLength(await realpath(fits.scratch), "utf8")).toBe(
          BROWSER_TMPDIR_MAX_BYTES,
        )
      } finally {
        await fits.close()
      }
      const root = await rootOfBytes(base, SCRATCH_ROOT_MAX_BYTES + 1)
      const over = new BrowserRunnerLifecycle(60_000)
      try {
        await expect(over.init(root)).rejects.toThrow(
          `over the 48-byte browser TMPDIR limit: the scratch root ${root} is too long; its real path may have at most ${SCRATCH_ROOT_MAX_BYTES} bytes`,
        )
      } finally {
        await over.close()
      }
    })
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("a default scratch root too long for a browser TMPDIR names the variable to set", async () => {
  const base = await mkdtemp(resolve(tmpdir(), "vfs-long-"))
  const lifecycle = new BrowserRunnerLifecycle(60_000)
  try {
    await withScratchEnv({ STORAGE_SCRATCH_ROOT: resolve(base, "x".repeat(48)) }, async () => {
      await expect(lifecycle.init()).rejects.toThrow(
        `set STORAGE_SCRATCH_ROOT to a directory whose real path has at most ${SCRATCH_ROOT_MAX_BYTES} bytes`,
      )
    })
  } finally {
    await lifecycle.close()
    await rm(base, { recursive: true, force: true })
  }
})

test("concurrent removal of a profile and its scratch directory removes both", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "vfs-remove-"))
  try {
    for (let round = 0; round < 10; round++) {
      const lifecycle = new BrowserRunnerLifecycle(60_000, 5000, undefined, "caller")
      await lifecycle.init(root)
      const profile = await lifecycle.directory(lifecycle.scratch, "vb-")
      await fillProfile(profile)
      // The caller's teardown removes the profile while an interrupted cleanup
      // removes the scratch directory that encloses it.
      await Promise.all([lifecycle.removeDirectory(profile), lifecycle.close()])
      expect(
        await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })),
      ).toEqual([])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

test("a removal that outlives its timeout still holds back the next removal", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "vfs-slow-remove-"))
  const lifecycle = new BrowserRunnerLifecycle(60_000, 5000, undefined, "caller")
  const realRm = fsPromises.rm
  const started: string[] = []
  let release = () => {}
  const held = new Promise<void>((done) => (release = done))
  let entered = () => {}
  const profileEntered = new Promise<void>((done) => (entered = done))
  const rm = spyOn(fsPromises, "rm").mockImplementation(async (path, options) => {
    started.push(String(path))
    if (String(path).endsWith("vb-held")) {
      entered()
      await held
    }
    return realRm(path, options)
  })
  try {
    await lifecycle.init(root)
    const profile = resolve(lifecycle.scratch, "vb-held")
    await mkdir(profile)
    jest.useFakeTimers()
    const first = lifecycle.removeDirectory(profile).then(
      () => "removed",
      (error: Error) => error.message,
    )
    await profileEntered
    jest.advanceTimersByTime(10_001)
    expect(await first).toContain("timed out")
    // The profile's deletion is still running; the enclosing directory must wait.
    const second = lifecycle.removeDirectory(lifecycle.scratch)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(started).toEqual([profile])
    jest.useRealTimers()
    release()
    await second
    expect(started).toEqual([profile, lifecycle.scratch])
    expect(
      await stat(lifecycle.scratch).then(
        () => "present",
        () => "gone",
      ),
    ).toBe("gone")
  } finally {
    jest.useRealTimers()
    release()
    rm.mockRestore()
    await lifecycle.close()
    await realRm(root, { recursive: true, force: true })
  }
})

/** The tail of each child stream a failed start reports. */
const START_OUTPUT_TAIL = 4096
/** The line a signal fixture prints once its lifecycle is set up. */
const READY_LINE = "ready"

interface StartingChild {
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
}

/** Decodes one child stream and keeps only its last START_OUTPUT_TAIL characters. */
class StreamTail {
  readonly #decoder = new TextDecoder()
  text = ""

  /** Decodes `chunk`, or flushes the decoder at EOF, and returns the decoded text. */
  push(chunk?: Uint8Array): string {
    const decoded = chunk ? this.#decoder.decode(chunk, { stream: true }) : this.#decoder.decode()
    const kept = decoded.length >= START_OUTPUT_TAIL ? decoded : this.text + decoded
    this.text = kept.slice(-START_OUTPUT_TAIL)
    return decoded
  }
}

/** Finds a complete stdout line equal to READY_LINE, however the line is split across chunks. */
class ReadyLine {
  #partial = ""
  /** The current line is already longer than the marker, so it cannot match. */
  #overlong = false

  /** Feeds decoded text; true when it completes a line equal to the marker. */
  feed(text: string): boolean {
    const segments = text.split("\n")
    const rest = segments.pop() ?? ""
    let found = false
    for (const segment of segments) found = this.#complete(segment) || found
    this.#extend(rest)
    return found
  }

  #complete(segment: string): boolean {
    const line = this.#partial + segment
    const match = !this.#overlong && line.replace(/\r$/, "") === READY_LINE
    this.#partial = ""
    this.#overlong = false
    return match
  }

  #extend(segment: string): void {
    if (this.#overlong) return
    this.#partial += segment
    if (this.#partial.length <= READY_LINE.length + 1) return
    this.#partial = ""
    this.#overlong = true
  }
}

interface WatchedChild {
  /** Resolves on the ready line; rejects with the exit code and both tails if the child ends first. */
  readonly ready: Promise<void>
  /** Resolves with the exit code once the child has exited and both streams reached EOF. */
  readonly done: Promise<number>
  readonly stdout: StreamTail
  readonly stderr: StreamTail
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  tail: StreamTail,
  onText: (text: string) => void,
): Promise<void> {
  for await (const chunk of stream) onText(tail.push(chunk))
  onText(tail.push())
}

/**
 * Settles only once both drains and the exit have settled, so a failed pipe read cannot let
 * cleanup run ahead of the child's exit. Rejects with the first read failure.
 */
async function joinChild(
  drains: readonly Promise<void>[],
  exited: Promise<number>,
): Promise<number> {
  const reads = await Promise.allSettled(drains)
  const code = await exited
  const failure = reads.find((read) => read.status === "rejected")
  if (failure) throw failure.reason
  return code
}

/** Kills the child and waits for it to exit, then removes `scratch` even if a read failed. */
async function stopChild(
  child: { kill(signal: "SIGKILL"): void },
  watch: WatchedChild,
  scratch?: string,
): Promise<void> {
  child.kill("SIGKILL")
  try {
    await watch.done
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * Reads both of a child's streams to EOF from spawn, so neither pipe closes while the child runs,
 * and reports the child ready when it prints the ready line.
 */
function watchChild(child: StartingChild): WatchedChild {
  const stdout = new StreamTail()
  const stderr = new StreamTail()
  const marker = new ReadyLine()
  const signalled = Promise.withResolvers<void>()
  const done = joinChild(
    [
      drain(child.stdout, stdout, (text) => {
        if (marker.feed(text)) signalled.resolve()
      }),
      drain(child.stderr, stderr, () => {}),
    ],
    child.exited,
  )
  const failed = done.then((code) => {
    throw new Error(
      `child exited ${code} before printing a "${READY_LINE}" line\n` +
        `stdout: ${stdout.text}\nstderr: ${stderr.text}`,
    )
  })
  return { ready: Promise.race([signalled.promise, failed]), done, stdout, stderr }
}

/** Spawns `bun --eval script` under the child cap, with every stream piped. */
function spawnEval(script: string, cwd?: string) {
  return Bun.spawn([process.execPath, "--eval", script], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_LIMIT_MS,
    killSignal: "SIGKILL",
  })
}

async function startFailure(watch: WatchedChild): Promise<string> {
  const error = await watch.ready.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof Error)) throw new Error("child reported ready")
  return error.message
}

test("the ready line matches only as a whole line, across chunks", () => {
  const split = new ReadyLine()
  expect(split.feed("starting\nrea")).toBe(false)
  expect(split.feed("dy")).toBe(false)
  expect(split.feed("\r\n")).toBe(true)
  for (const line of ["already initialized\n", "ready to go\n", "not ready\n"])
    expect(new ReadyLine().feed(line)).toBe(false)
  const long = new ReadyLine()
  expect(long.feed("x".repeat(START_OUTPUT_TAIL * 4))).toBe(false)
  expect(long.feed("ready\n")).toBe(false)
  expect(long.feed("ready\n")).toBe(true)
})

test("a child that fails on import reports its exit code and stderr", async () => {
  const child = spawnEval('import "./missing-signal-fixture.ts";', tmpdir())
  const watch = watchChild(child)
  try {
    const message = await startFailure(watch)
    expect(message).toStartWith('child exited 1 before printing a "ready" line\nstdout: \nstderr: ')
    expect(message).toContain("missing-signal-fixture")
  } finally {
    await stopChild(child, watch)
  }
})

test("a log line containing ready does not count as ready", async () => {
  const child = spawnEval(
    'process.stdout.write("already initialized\\n"); console.error("startup failed"); process.exit(7);',
  )
  const watch = watchChild(child)
  try {
    expect(await startFailure(watch)).toBe(
      'child exited 7 before printing a "ready" line\nstdout: already initialized\n\nstderr: startup failed\n',
    )
  } finally {
    await stopChild(child, watch)
  }
})

test("a failed start reports only the last 4096 characters of each stream", async () => {
  const child = spawnEval(
    'process.stdout.write("o".repeat(1 << 20) + "OUT"); process.stderr.write("e".repeat(1 << 20) + "ERR"); process.exitCode = 3;',
  )
  const watch = watchChild(child)
  try {
    expect(await startFailure(watch)).toStartWith('child exited 3 before printing a "ready" line')
    expect(watch.stdout.text).toBe("o".repeat(START_OUTPUT_TAIL - 3) + "OUT")
    expect(watch.stderr.text).toBe("e".repeat(START_OUTPUT_TAIL - 3) + "ERR")
  } finally {
    await stopChild(child, watch)
  }
})

test("a failed pipe read holds the child join until the child exits", async () => {
  const readFailure = new Error("stderr read failed")
  const exit = Promise.withResolvers<number>()
  const join = joinChild([Promise.resolve(), Promise.reject(readFailure)], exit.promise)
  const outcome = join.catch((error: unknown) => error)
  // A macrotask turn: both drains have settled and every microtask after them has run.
  await Bun.sleep(0)
  expect(Bun.peek.status(join)).toBe("pending")
  exit.resolve(137)
  expect(await outcome).toBe(readFailure)
})

test("a failed pipe read still reaps the child before removing its scratch directory", async () => {
  const scratch = await mkdtemp(resolve(tmpdir(), "vfs-read-"))
  const child = spawnEval("await Bun.stdin.text();")
  const readFailure = new Error("stderr read failed")
  let scratchAtExit: boolean | undefined
  const watch = watchChild({
    stdout: child.stdout,
    stderr: new ReadableStream({ pull: (controller) => controller.error(readFailure) }),
    exited: child.exited.then((code) => {
      scratchAtExit = existsSync(scratch)
      return code
    }),
  })
  const readyOutcome = watch.ready.catch((error: unknown) => error)
  expect(await stopChild(child, watch, scratch).catch((error: unknown) => error)).toBe(readFailure)
  expect(await readyOutcome).toBe(readFailure)
  expect(child.signalCode).toBe("SIGKILL")
  // The child had exited while its scratch directory still existed, and cleanup then removed it.
  expect(scratchAtExit).toBe(true)
  expect(existsSync(scratch)).toBe(false)
})

test("a child can keep writing to stdout after ready", async () => {
  const child = spawnEval(
    'console.log("ready"); await Bun.stdin.text(); process.stdout.write("cleanup\\n");',
  )
  const watch = watchChild(child)
  try {
    await watch.ready
    await child.stdin.end()
    expect(await watch.done).toBe(0)
    expect(watch.stdout.text).toBe("ready\ncleanup\n")
    expect(watch.stderr.text).toBe("")
  } finally {
    await stopChild(child, watch)
  }
})

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  test(`${signal} exits only after the profile and its scratch directory are removed`, async () => {
    const root = await mkdtemp(resolve(tmpdir(), "vfs-signal-"))
    // A context that takes a while to close, so a second signal lands mid-teardown.
    const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
      const lifecycle = new BrowserRunnerLifecycle(60_000);
      await lifecycle.init(${JSON.stringify(root)});
      const profile = await lifecycle.directory(lifecycle.scratch, "vb-");
      await Bun.write(profile + "/state", "x");
      (lifecycle as unknown as { contexts: Set<unknown> }).contexts.add({ creation: Promise.resolve({ close: () => new Promise((done) => setTimeout(done, 300)) }), stopped: false });
      console.log("ready");
      await new Promise(() => setInterval(() => {}, 1000));`
    const child = spawnEval(script)
    const watch = watchChild(child)
    try {
      await watch.ready
      child.kill(signal)
      await Bun.sleep(50)
      child.kill(signal)
      expect(await child.exited).toBe(1)
      expect(child.signalCode).toBeNull()
      expect(
        await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })),
      ).toEqual([])
    } finally {
      await stopChild(child, watch, root)
    }
  })

for (const interruption of ["caller", "standalone"] as const)
  test(`${interruption} browser launch owns its signals and startup timeout`, async () => {
    const lifecycle = new BrowserRunnerLifecycle(600_000, 5000, undefined, interruption)
    const launch = spyOn(engines.chromium, "launchPersistentContext").mockRejectedValue(
      new Error("launch boundary"),
    )
    try {
      await expect(lifecycle.persistent("chromium", "/unused/profile")).rejects.toThrow(
        "launch boundary",
      )
      expect(launch.mock.calls[0]?.[1]).toMatchObject({
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        timeout: interruption === "standalone" ? browserLaunchTimeoutMs : 20_000,
      })
    } finally {
      await expect(lifecycle.close()).rejects.toThrow("cleanup failed")
      launch.mockRestore()
    }
  })

test("concurrent embedded lifecycles keep a short caller TMPDIR alive without clobbering it", async () => {
  const root = await mkdtemp(resolve("/tmp", "w-tmp-"))
  const previousTmp = process.env.TMPDIR
  const previousScratch = process.env.SCRATCH
  process.env.TMPDIR = root
  delete process.env.SCRATCH
  const first = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller")
  const second = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller")
  try {
    await Promise.all([first.init(root), second.init(root)])
    expect(process.env.TMPDIR).toBe(root)
    await first.close()
    expect(process.env.TMPDIR).toBe(root)
    expect((await stat(root)).isDirectory()).toBe(true)
    await second.close()
    expect(process.env.TMPDIR).toBe(root)
    expect((await stat(root)).isDirectory()).toBe(true)
  } finally {
    await Promise.allSettled([first.close(), second.close()])
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    if (previousScratch === undefined) delete process.env.SCRATCH
    else process.env.SCRATCH = previousScratch
    await rm(root, { recursive: true, force: true })
  }
})
