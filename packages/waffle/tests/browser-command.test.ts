import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runBrowserSuite } from "../scripts/browser-command.ts"
import { readPidFile, waitForPidFile } from "./pid-file.ts"
import {
  scratchRootMaxBytes,
  SHORT_TEMPORARY_DIRECTORY,
  SUITE_TMPDIR_LAYOUT,
  SUPERVISOR_TMP_PREFIX,
} from "../testing/browser-tmpdir.ts"

const linuxTest = process.platform === "linux" ? test : test.skip
const repo = resolve(import.meta.dir, "..")
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z"
  } catch {
    return false
  }
}
function kill(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return
  try {
    process.kill(pid, signal)
  } catch {}
}

linuxTest(
  "browser cancellation waits for bounded owner cleanup and retires detached children",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "wc-"))
    const controller = new AbortController()
    const suite = join(root, "suite.ts")
    writeFileSync(
      suite,
      `
import {writeFileSync} from "node:fs";
const browser = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {detached:true, stdout:"ignore", stderr:"ignore"});
writeFileSync(process.env.PROBE + "/browser", String(browser.pid));
process.once("SIGTERM", () => { setTimeout(() => { browser.kill("SIGKILL"); writeFileSync(process.env.PROBE + "/cleaned", ""); process.exit(1); }, 2500); });
writeFileSync(process.env.PROBE + "/ready", String(process.pid));
setInterval(() => {}, 1000);
`,
    )
    let execution: Promise<void> | undefined
    try {
      execution = runBrowserSuite([process.execPath, suite], {
        cwd: root,
        env: { ...process.env, PROBE: root },
        signal: controller.signal,
      })
      // Attach immediately: cancellation must reject, not leak an unhandled rejection.
      const outcome = execution.then(
        () => false,
        () => true,
      )
      await waitForPidFile(join(root, "ready"), 5000)
      controller.abort()
      expect(await outcome).toBe(true)
      expect(existsSync(join(root, "cleaned"))).toBe(true)
      expect(alive(await waitForPidFile(join(root, "browser"), 0))).toBe(false)
    } finally {
      controller.abort()
      await execution?.catch(() => {})
      kill(readPidFile(join(root, "browser")), "SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  15_000,
)

type ContainedMode =
  | "normal"
  | "fast-exit"
  | "killed-owner"
  | "hung-owner"
  | "killed-launcher"
  | "deadline"
const stopReasons: Record<ContainedMode, ((budget: number) => string) | undefined> = {
  normal: undefined,
  "fast-exit": undefined,
  "killed-owner": undefined,
  "hung-owner": () => "it received SIGTERM",
  "killed-launcher": () => "its launcher exited",
  deadline: (budget) => `its ${budget} ms deadline passed`,
}
/** The suite budget every mode but `deadline` runs under, which no fixture reaches. */
const SUITE_BUDGET_MS = 5000
/** The first deadline tried, and the longest; only the latter bounds a hang. */
const FIRST_DEADLINE_MS = 100
const LAST_DEADLINE_MS = 6400
/**
 * How long past its budget a supervisor may take to stop the suite and retire its children. Each
 * run's hang cap is its budget plus this, so a longer last deadline never fails a correct one.
 */
const RETIRE_MARGIN_MS = 5000
/**
 * Runs one contained suite. The deadline mode retires children only if the deadline passes while
 * the suite runs, and the supervisor's clock starts before the suite's runtime does: under load,
 * startup can outlast a short deadline. A run the deadline cut short before the suite was ready
 * proves nothing, so it repeats with the deadline doubled.
 */
async function containedFixture(mode: ContainedMode): Promise<void> {
  if (mode !== "deadline") {
    await containedRun(mode, SUITE_BUDGET_MS)
    return
  }
  for (let budget = FIRST_DEADLINE_MS; budget <= LAST_DEADLINE_MS; budget *= 2)
    if (await containedRun(mode, budget)) return
  throw Error(`the suite never started within a ${LAST_DEADLINE_MS} ms deadline`)
}
/** The suite's process id once it is ready, or undefined if it exited before that. */
async function suiteReady(path: string, exited: () => boolean): Promise<number | undefined> {
  for (;;) {
    const pid = readPidFile(path)
    if (pid !== undefined) return pid
    if (exited()) return readPidFile(path)
    await Bun.sleep(10)
  }
}
/**
 * Waits for the supervisor to retire the suite's child and remove its scratch. A suite stopped
 * before it wrote a file has nothing of it to check.
 */
async function expectRetired(root: string, browser: number | undefined): Promise<void> {
  const scratchFile = join(root, "scratch")
  const scratch = existsSync(scratchFile) ? readFileSync(scratchFile, "utf8").split("\n") : []
  const end = Date.now() + RETIRE_MARGIN_MS
  while ((browser !== undefined && alive(browser)) || scratch.some(existsSync)) {
    if (Date.now() >= end) throw Error("orphan supervisor did not finish cleanup")
    await Bun.sleep(10)
  }
  if (browser !== undefined) expect(alive(browser)).toBe(false)
  for (const directory of scratch) expect(existsSync(directory)).toBe(false)
}
/** Returns false when the deadline stopped the suite before it was ready. */
async function containedRun(mode: ContainedMode, budget: number): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), "wc-"))
  const suite = join(root, "suite.ts")
  const supervisor = resolve(repo, "scripts/browser-supervisor.ts")
  writeFileSync(
    suite,
    `
import {writeFileSync} from "node:fs";
process.on("SIGTERM", () => {});
const browser = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {detached:true, stdout:"ignore", stderr:"ignore"});
writeFileSync(process.env.PROBE + "/browser", String(browser.pid));
writeFileSync(process.env.PROBE + "/scratch", process.env.STORAGE_SCRATCH_ROOT + "\\n" + process.env.WAFFLE_BROWSER_SHM_ROOT);
writeFileSync(process.env.PROBE + "/ready", String(process.pid));
if (process.env.MODE === "fast-exit") process.exit(0);
if (process.env.MODE === "normal") { browser.kill("SIGKILL"); await browser.exited; process.exit(0); }
setInterval(() => {}, 1000);
`,
  )
  const outer = join(root, "outer.ts")
  writeFileSync(
    outer,
    `
const supervisor = Bun.spawn([process.execPath, ${JSON.stringify(supervisor)}, "100", process.execPath, ${JSON.stringify(suite)}], {env:{...process.env, WAFFLE_BROWSER_PARENT:String(process.pid)}, detached:true, stdout:"ignore", stderr:"inherit"});
await supervisor.exited;
`,
  )
  const command =
    mode === "killed-launcher"
      ? [process.execPath, outer]
      : [process.execPath, supervisor, "100", process.execPath, suite]
  const child = Bun.spawn(command, {
    env: {
      ...process.env,
      PROBE: root,
      MODE: mode,
      WAFFLE_BROWSER_PARENT: String(process.pid),
      WAFFLE_BROWSER_TIMEOUT: String(budget),
    },
    detached: true,
    stdout: "ignore",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  let exited = false
  void child.exited.then(() => (exited = true))
  try {
    const owner = await suiteReady(join(root, "ready"), () => exited)
    if (owner === undefined) {
      if (mode !== "deadline") throw Error(`the ${mode} suite exited before it was ready`)
      // A suite stopped after it spawned its child still had that child retired.
      await expectRetired(root, readPidFile(join(root, "browser")))
      return false
    }
    if (mode === "killed-owner") kill(owner, "SIGKILL")
    if (mode === "hung-owner") child.kill("SIGTERM")
    if (mode === "killed-launcher") child.kill("SIGKILL")
    const exit = await Promise.race([
      child.exited,
      Bun.sleep(budget + RETIRE_MARGIN_MS).then(() => {
        throw Error("supervisor did not retire child")
      }),
    ])
    expect(exit === 0).toBe(mode === "normal" || mode === "fast-exit")
    await expectRetired(root, await waitForPidFile(join(root, "browser"), 0))
    const stops = (await stderr).match(
      /Browser supervisor sent SIGTERM after \d+ ms because [^:]+/g,
    )
    const reason = stopReasons[mode]?.(budget)
    expect(stops ?? []).toEqual(reason ? [expect.stringContaining(`because ${reason}`)] : [])
    return true
  } finally {
    child.kill("SIGKILL")
    await child.exited
    kill(readPidFile(join(root, "browser")), "SIGKILL")
    kill(readPidFile(join(root, "ready")), "SIGKILL")
    rmSync(root, { recursive: true, force: true })
  }
}
for (const mode of Object.keys(stopReasons) as ContainedMode[])
  linuxTest(
    `browser containment retires detached children after ${mode}`,
    () => containedFixture(mode),
    60_000,
  )

for (const mode of ["success", "failure", "interrupted"] as const)
  linuxTest(
    `browser supervisor preserves dispatcher short TMPDIR after ${mode}`,
    async () => {
      const base = realpathSync(SHORT_TEMPORARY_DIRECTORY)
      const prefix = join(base, "wc-short-")
      const root = mkdtempSync(prefix + "x".repeat(47 - prefix.length - 6))
      const suite = join(root, "suite.ts")
      try {
        expect(realpathSync(root).length).toBe(47)
        mkdirSync(join(root, "unrelated"))
        writeFileSync(join(root, "unrelated", "keep"), "dispatcher-owned")
        writeFileSync(
          suite,
          `import { writeFileSync } from "node:fs";
import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
writeFileSync(process.env.PROBE + "/state.json", JSON.stringify({
  tmp: process.env.TMPDIR, scratch: process.env.SCRATCH,
  owned: process.env.STORAGE_SCRATCH_ROOT, gpu: process.env.GPU_SCRATCH_ROOT, shm: process.env.WAFFLE_BROWSER_SHM_ROOT,
}));
const lifecycle = new BrowserRunnerLifecycle(5000);
try {
  await lifecycle.init();
  writeFileSync(process.env.PROBE + "/initialized", process.env.TMPDIR);
  if (${JSON.stringify(mode)} === "failure") throw Error("intentional suite failure");
  if (${JSON.stringify(mode)} === "interrupted") {
    process.kill(process.ppid, "SIGTERM");
    await Bun.sleep(10000);
  }
} finally { await lifecycle.close(); }
`,
        )
        const failure = await runBrowserSuite([process.execPath, suite], {
          cwd: repo,
          env: {
            ...process.env,
            PROBE: root,
            TMPDIR: root,
            SCRATCH: root,
            STORAGE_SCRATCH_ROOT: root,
            PROCESS_SCRATCH_ROOT: root,
          },
          timeoutMs: 5000,
        }).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(readFileSync(join(root, "initialized"), "utf8")).toBe(root)
        expect(failure instanceof Error).toBe(mode !== "success")
        const state: unknown = JSON.parse(readFileSync(join(root, "state.json"), "utf8"))
        expect(state).toMatchObject({ tmp: root, scratch: root })
        expect(readdirSync(root).toSorted()).toEqual([
          "initialized",
          "state.json",
          "suite.ts",
          "unrelated",
        ])
        expect(readFileSync(join(root, "unrelated", "keep"), "utf8")).toBe("dispatcher-owned")
        if (!state || typeof state !== "object" || !("owned" in state) || !("shm" in state))
          throw Error("Missing supervisor ownership report")
        expect(typeof state.owned).toBe("string")
        expect(typeof state.shm).toBe("string")
        if (typeof state.owned !== "string" || typeof state.shm !== "string")
          throw Error("Invalid supervisor ownership report")
        expect(state.owned.startsWith(root + "/wb-")).toBe(true)
        expect(state).toMatchObject({ gpu: state.owned })
        expect(state.shm.startsWith("/dev/shm/wb-")).toBe(true)
        expect(existsSync(state.owned)).toBe(false)
        expect(existsSync(state.shm)).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    15_000,
  )

linuxTest(
  "browser supervisor falls back for a 47-character, 91-byte dispatcher TMPDIR",
  async () => {
    const base = realpathSync(SHORT_TEMPORARY_DIRECTORY)
    const root = mkdtempSync(join(base, "wc-byte-"))
    const dispatcher = join(root, "x".repeat(47 - root.length - 1 - 22) + "界".repeat(22))
    try {
      mkdirSync(dispatcher)
      writeFileSync(join(dispatcher, "keep"), "dispatcher-owned")
      expect(realpathSync(dispatcher).length).toBe(47)
      expect(Buffer.byteLength(realpathSync(dispatcher), "utf8")).toBe(91)
      const suite = join(root, "suite.ts")
      writeFileSync(
        suite,
        `import { writeFileSync } from "node:fs";
import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
writeFileSync(process.env.PROBE + "/before", process.env.TMPDIR);
writeFileSync(process.env.PROBE + "/owned", process.env.STORAGE_SCRATCH_ROOT + "\\n" + process.env.WAFFLE_BROWSER_SHM_ROOT);
const lifecycle = new BrowserRunnerLifecycle(5000);
try {
  await lifecycle.init();
  writeFileSync(process.env.PROBE + "/initialized", process.env.TMPDIR);
} finally { await lifecycle.close(); }
`,
      )
      await runBrowserSuite([process.execPath, suite], {
        cwd: repo,
        env: {
          ...process.env,
          PROBE: root,
          TMPDIR: dispatcher,
          SCRATCH: dispatcher,
          STORAGE_SCRATCH_ROOT: root,
          PROCESS_SCRATCH_ROOT: root,
        },
        timeoutMs: 5000,
      })
      const before = readFileSync(join(root, "before"), "utf8")
      expect(before).not.toBe(dispatcher)
      expect(before.startsWith(root + "/wb-")).toBe(true)
      expect(Buffer.byteLength(before, "utf8")).toBeLessThanOrEqual(48)
      expect(
        Buffer.byteLength(readFileSync(join(root, "initialized"), "utf8"), "utf8"),
      ).toBeLessThanOrEqual(48)
      expect(readFileSync(join(dispatcher, "keep"), "utf8")).toBe("dispatcher-owned")
      expect(readdirSync(dispatcher)).toEqual(["keep"])
      const owned = readFileSync(join(root, "owned"), "utf8").split("\n")
      expect(owned).toHaveLength(2)
      for (const directory of owned) expect(existsSync(directory)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

/** Runs a marker suite under the browser supervisor with `scratchRoot` as its scratch root. */
async function superviseUnder(scratchRoot: string, probe: string) {
  const suite = join(probe, "suite.ts")
  writeFileSync(
    suite,
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(join(probe, "ran"))}, "")\n`,
  )
  const child = Bun.spawn(
    [
      process.execPath,
      resolve(repo, "scripts/browser-supervisor.ts"),
      "5000",
      process.execPath,
      suite,
    ],
    {
      env: {
        ...process.env,
        STORAGE_SCRATCH_ROOT: scratchRoot,
        PROCESS_SCRATCH_ROOT: scratchRoot,
        SCRATCH: "",
        WAFFLE_BROWSER_PARENT: String(process.pid),
      },
      stdout: "ignore",
      stderr: "pipe",
      timeout: 10_000,
    },
  )
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  return { exit, stderr, ran: existsSync(join(probe, "ran")), left: readdirSync(scratchRoot) }
}

linuxTest(
  "the browser supervisor takes only a root its suites' deepest TMPDIR fits under",
  async () => {
    // `<root>/wb-XXXXXX` plus a control's `/x/w-XXXXXX` must fit the 48-byte browser limit.
    const budget = scratchRootMaxBytes(SUPERVISOR_TMP_PREFIX, SUITE_TMPDIR_LAYOUT)
    expect(budget).toBe(27)
    const probe = mkdtempSync(join(realpathSync(SHORT_TEMPORARY_DIRECTORY), "wc-budget-"))
    const rootOf = (bytes: number) => {
      const root = join(probe, String(bytes).padEnd(bytes - probe.length - 1, "r"))
      mkdirSync(root)
      return root
    }
    try {
      const over = await superviseUnder(rootOf(budget + 1), probe)
      expect(over.exit).not.toBe(0)
      expect(over.stderr).toContain(`its real path may have at most ${budget} bytes`)
      expect(over.ran).toBe(false)
      expect(over.left).toEqual([])
      const fits = await superviseUnder(rootOf(budget), probe)
      expect(fits).toMatchObject({ exit: 0, ran: true, left: [] })
    } finally {
      rmSync(probe, { recursive: true, force: true })
    }
  },
)

linuxTest("passing control output cannot clear an outer supervisor deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "wc-deadline-"))
  const suite = join(root, "suite.ts")
  const recorder = join(root, "recorder.ts")
  try {
    writeFileSync(
      suite,
      `import { writeFileSync } from "node:fs";
const interrupted=Promise.withResolvers<void>();
process.on("SIGTERM", () => interrupted.resolve());
await interrupted.promise;
writeFileSync(process.env.PROBE + "/verdict", JSON.stringify({status:"pass"}));
`,
    )
    writeFileSync(
      recorder,
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
const child=Bun.spawn([process.execPath, ${JSON.stringify(suite)}], {stdout:"inherit",stderr:"inherit"});
const code=await child.exited;
writeFileSync(process.env.PROBE + "/child-exit", String(code));
process.exitCode=code;
`,
    )
    await expect(
      runBrowserSuite([process.execPath, recorder], {
        cwd: root,
        env: { ...process.env, PROBE: root, STORAGE_SCRATCH_ROOT: root },
        timeoutMs: 200,
      }),
    ).rejects.toThrow("Browser suite failed (1)")
    expect(readFileSync(join(root, "child-exit"), "utf8")).toBe("0")
    expect(JSON.parse(readFileSync(join(root, "verdict"), "utf8"))).toEqual({ status: "pass" })
    expect(readdirSync(root).filter((name) => name.startsWith("wb-"))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
