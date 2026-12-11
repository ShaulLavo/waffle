import { lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { tmpdir } from "node:os"
import { chromium, firefox, webkit, type Browser, type BrowserContext } from "playwright"
import { BROWSER_TMPDIR_MAX_BYTES } from "./browser-tmpdir.js"
import { SerializableAggregateError } from "./error-serialization.js"
import { boundWebKitError } from "./webkit-diagnostics.js"
import { confirmPlaywrightLaunchExit } from "./playwright-launch-exit.js"
import { browserLaunchTimeoutMs } from "./browser-timeouts.js"
import { launchTracked } from "./browser-processes.js"
import {
  stopBrowserResource,
  type BrowserResourceOwner,
  type OrphanWait,
  type ResourceCloseObserver,
} from "./process-recycling-browser-runner-control.js"
import {
  navigationServerError,
  storageNavigationResponse,
  type NavigationServerEvent,
} from "./storage-navigation-diagnostics.js"

export const engines = { chromium, firefox, webkit }
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
/** The lifecycle (standalone) or its caller (embedded) owns signals, never Playwright. */
const PLAYWRIGHT_SIGNALS_OFF = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
const EMBEDDED_LAUNCH_TIMEOUT_MS = 20_000
function launchFailure(engine: keyof typeof engines, error: unknown): never {
  // Control reports can nest the launch error in JSON before printing it.
  if (engine === "webkit") boundWebKitError(error)
  throw error
}
type Owner<T extends Browser | BrowserContext> = BrowserResourceOwner & {
  creation: Promise<T>
  parent?: Owner<Browser>
}
type NavigationServerObserver = (event: NavigationServerEvent) => void
function acquireNavigationObserver(
  getObserver: () => NavigationServerObserver,
): NavigationServerObserver {
  try {
    return getObserver()
  } catch {
    return () => {}
  }
}
async function bounded<T>(operation: Promise<T>, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Browser runner ${phase} timed out`)), 10000)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    clearTimeout(timer)
  }
}
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}
/** Bun's recursive `rm` can resolve with the tree still present when another
 * removal of an overlapping tree runs at the same time (Node removes it). Removals
 * are serialized by the lifecycle; this also confirms the path is gone. */
async function removeTree(path: string, attempts = 40): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await rm(path, { recursive: true, force: true })
    if (!(await present(path))) return
    await Bun.sleep(100)
  }
  throw new Error(`${path} still exists after ${attempts} removal attempts`)
}
async function closeMatchingResource<T extends Browser | BrowserContext>(
  owners: Set<Owner<T>>,
  resource: T,
  phase: string,
  orphans: OrphanWait,
): Promise<void> {
  for (const owner of owners) {
    const allocated = await bounded(
      owner.creation.catch(() => undefined),
      phase,
    )
    if (allocated === resource) await stopBrowserResource(owners, owner, undefined, orphans)
  }
}
const SCRATCH_PREFIX = "w-"
/** Bytes `mkdtemp` adds under a scratch root: a separator, the prefix and six random characters. */
const SCRATCH_SUFFIX_BYTES = Buffer.byteLength(`/${SCRATCH_PREFIX}XXXXXX`, "utf8")
/** The longest real path a scratch root may have and still leave a short enough browser TMPDIR. */
export const SCRATCH_ROOT_MAX_BYTES = BROWSER_TMPDIR_MAX_BYTES - SCRATCH_SUFFIX_BYTES

/**
 * Where a runner keeps its scratch when the caller names no root: `STORAGE_SCRATCH_ROOT`, else the
 * system temporary directory, which honours `TMPDIR`.
 */
export function defaultScratchRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  temporary: () => string = tmpdir,
): string {
  return env.STORAGE_SCRATCH_ROOT ?? temporary()
}

/** Names the remedy: the variable when the root was the default, else the caller's own root. */
function scratchTooLong(scratch: string, bytes: number, root: string | undefined): string {
  const limit = `${bytes} bytes, over the ${BROWSER_TMPDIR_MAX_BYTES}-byte browser TMPDIR limit`
  const remedy =
    root === undefined
      ? `set STORAGE_SCRATCH_ROOT to a directory whose real path has at most ${SCRATCH_ROOT_MAX_BYTES} bytes`
      : `the scratch root ${root} is too long; its real path may have at most ${SCRATCH_ROOT_MAX_BYTES} bytes`
  return `Browser scratch ${scratch} is ${limit}: ${remedy}`
}

/** Register ownership before allocation. Unconfirmed shutdown stops admission;
 * bounded cleanup attempts every resource, retaining profiles for outer teardown. */
export class BrowserRunnerLifecycle {
  private directories = new Set<Promise<string>>()
  private removals: Promise<void> = Promise.resolve()
  private browsers = new Set<Owner<Browser>>()
  private contexts = new Set<Owner<BrowserContext>>()
  private readonly resolvedBrowsers = new WeakMap<Browser, Owner<Browser>>()
  private readonly resolvedContexts = new WeakMap<BrowserContext, Owner<BrowserContext>>()
  private cleaning?: Promise<void>
  private admissionStopped = false
  private controllerInterruption = false
  private server?: ReturnType<typeof Bun.serve>
  private previousTmp = process.env.TMPDIR
  private ownedTmp = false
  /** The only process signal owner: Playwright's handlers are disabled at launch so
   * they cannot kill browsers or exit mid-cleanup. A repeated signal joins the
   * running teardown; the process exits only after cleanup settles or the hard fence. */
  /** Ends teardown's wait for a browser's orphaned processes: aborted by an interruption or by
   * the signal `close()` was given. */
  private readonly teardown = new AbortController()
  private interrupted = () => {
    if (this.controllerInterruption) return
    this.controllerInterruption = true
    this.teardown.abort("interrupted")
    void this.close()
      .catch(console.error)
      .finally(() => process.exit(1))
  }
  private deadline: ReturnType<typeof setTimeout> | undefined
  scratch = ""
  get controllerInterrupted(): boolean {
    return this.controllerInterruption
  }
  get remaining(): { browsers: number; contexts: number; directories: number } {
    return {
      browsers: this.browsers.size,
      contexts: this.contexts.size,
      directories: this.directories.size,
    }
  }
  stopAdmission(): void {
    this.admissionStopped = true
  }
  constructor(
    timeoutMs = 600_000,
    private cleanupTimeoutMs = 10_000,
    private observeBrowserClose?: ResourceCloseObserver,
    private readonly interruption: "standalone" | "caller" = "standalone",
  ) {
    if (interruption === "caller") return
    for (const signal of SIGNALS) process.on(signal, this.interrupted)
    this.deadline = setTimeout(() => {
      console.error("Browser runner timed out")
      this.interrupted()
    }, timeoutMs)
  }
  private assertLive(): void {
    if (this.cleaning || this.admissionStopped)
      throw new Error("Browser runner is shutting down; no further admission")
  }
  async directory(root: string, prefix: string): Promise<string> {
    this.assertLive()
    await mkdir(root, { recursive: true })
    this.assertLive()
    const creation = mkdtemp(resolve(root, prefix))
    this.directories.add(creation)
    const path = await creation
    this.assertLive()
    return path
  }
  private async hasShortTmpDir(): Promise<boolean> {
    if (!process.env.TMPDIR) return false
    try {
      const resolved = await realpath(process.env.TMPDIR)
      return (
        Buffer.byteLength(resolved, "utf8") <= BROWSER_TMPDIR_MAX_BYTES &&
        (await stat(resolved)).isDirectory()
      )
    } catch {
      return false
    }
  }
  private restoreTmp(): void {
    if (!this.ownedTmp) return
    if (this.previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = this.previousTmp
    this.ownedTmp = false
  }
  async init(root?: string): Promise<void> {
    this.scratch = await this.directory(root ?? defaultScratchRoot(), SCRATCH_PREFIX)
    // The remote dispatcher or an embedding caller already owns a physically short
    // TMPDIR. Do not add another profile component or mutate process-global TMPDIR.
    const keepExistingTmp =
      this.interruption === "caller" ||
      (Boolean(process.env.TMPDIR) && process.env.TMPDIR === process.env.SCRATCH)
    if (keepExistingTmp && (await this.hasShortTmpDir())) return
    const scratch = await realpath(this.scratch)
    const bytes = Buffer.byteLength(scratch, "utf8")
    if (bytes > BROWSER_TMPDIR_MAX_BYTES) throw new Error(scratchTooLong(scratch, bytes, root))
    this.assertLive()
    this.previousTmp = process.env.TMPDIR
    this.ownedTmp = true
    process.env.TMPDIR = this.scratch
  }
  async removeDirectory(path: string): Promise<void> {
    // One removal at a time: a profile and its enclosing scratch directory can be
    // removed concurrently by the caller's teardown and an interrupted cleanup. The
    // queue follows the real deletion; the bound applies only to this caller's wait.
    const deletion = this.removals.then(() => removeTree(path))
    this.removals = deletion.catch(() => {})
    await bounded(deletion, `remove ${path}`)
    for (const pending of this.directories)
      if (
        (await bounded(
          pending.catch(() => undefined),
          "directory allocation",
        )) === path
      )
        this.directories.delete(pending)
  }
  serve(
    routes: Record<string, Blob | string>,
    port = 0,
    getObserver: () => NavigationServerObserver = () => () => {},
  ): string {
    this.assertLive()
    if (this.server) throw new Error("Runner already owns a server")
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch(request) {
        // Bind the case at request arrival so a later abort cannot enter another case.
        return storageNavigationResponse(request, routes, acquireNavigationObserver(getObserver))
      },
      error(error) {
        try {
          acquireNavigationObserver(getObserver)(navigationServerError(error))
        } catch {}
      },
    })
    return `http://127.0.0.1:${this.server.port}`
  }
  private launchOptions(env?: Readonly<Record<string, string>>) {
    return {
      ...PLAYWRIGHT_SIGNALS_OFF,
      headless: true,
      timeout:
        this.interruption === "standalone" ? browserLaunchTimeoutMs : EMBEDDED_LAUNCH_TIMEOUT_MS,
      artifactsDir: this.scratch,
      downloadsPath: this.scratch,
      tracesDir: this.scratch,
      ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
    }
  }
  private failedLaunchConfirmation(name: keyof typeof engines) {
    return (error: unknown, deadline: number) =>
      confirmPlaywrightLaunchExit(
        name,
        error,
        deadline,
        // The embedded host reports the original launch failure through start().
        this.interruption === "standalone" ? { cause: error } : undefined,
      )
  }
  async launch(
    name: keyof typeof engines,
    env?: Readonly<Record<string, string>>,
  ): Promise<Browser> {
    this.assertLive()
    if (name === "firefox") {
      // Playwright allocates the temporary profile before checking its bundled executable.
      const executable = engines.firefox.executablePath()
      if (!(await Bun.file(executable).exists()))
        throw new Error(
          `Firefox executable doesn't exist at ${executable}. Run bunx playwright install firefox.`,
        )
      this.assertLive()
    }
    const { creation, processes } = launchTracked(name, this.launchOptions(env), (options) =>
      engines[name].launch(options),
    )
    const owner: Owner<Browser> = {
      confirmFailedLaunch: this.failedLaunchConfirmation(name),
      observeClose: this.observeBrowserClose,
      creation: creation.catch((error: unknown) => launchFailure(name, error)),
      processes,
      stopped: false,
    }
    this.browsers.add(owner)
    const browser = await owner.creation
    this.resolvedBrowsers.set(browser, owner)
    this.assertLive()
    return browser
  }
  async newContext(browser: Browser): Promise<BrowserContext> {
    this.assertLive()
    const owner: Owner<BrowserContext> = {
      creation: browser.newContext(),
      parent: this.resolvedBrowsers.get(browser),
      stopped: false,
    }
    this.contexts.add(owner)
    const context = await owner.creation
    this.resolvedContexts.set(context, owner)
    this.assertLive()
    return context
  }
  /** `env` adds to this process's environment for the browser, never replaces it. */
  async persistent(
    name: keyof typeof engines,
    profile: string,
    args?: readonly string[],
    env?: Readonly<Record<string, string>>,
  ): Promise<BrowserContext> {
    this.assertLive()
    const options = {
      ...this.launchOptions(env),
      ...(args === undefined ? {} : { args: Array.from(args) }),
    }
    const { creation, processes } = launchTracked(name, options, (tagged) =>
      engines[name].launchPersistentContext(profile, tagged),
    )
    const owner: Owner<BrowserContext> = {
      confirmFailedLaunch: this.failedLaunchConfirmation(name),
      creation: creation.catch((error: unknown) => launchFailure(name, error)),
      processes,
      stopped: false,
    }
    this.contexts.add(owner)
    const context = await owner.creation
    this.resolvedContexts.set(context, owner)
    const browser = context.browser()
    if (browser) {
      owner.parent = { creation: Promise.resolve(browser), processes, stopped: false }
      this.browsers.add(owner.parent)
      this.resolvedBrowsers.set(browser, owner.parent)
    }
    this.assertLive()
    return context
  }
  async closeContext(context: BrowserContext): Promise<void> {
    try {
      const direct = this.resolvedContexts.get(context)
      if (direct)
        await stopBrowserResource(this.contexts, direct, this.cleanupTimeoutMs, this.orphans)
      else await closeMatchingResource(this.contexts, context, "context allocation", this.orphans)
      const browser = context.browser()
      if (browser) await this.closeBrowser(browser)
    } catch (error) {
      this.admissionStopped = true
      throw error
    }
  }
  async closeBrowser(browser: Browser): Promise<void> {
    try {
      const direct = this.resolvedBrowsers.get(browser)
      if (direct) {
        await stopBrowserResource(this.browsers, direct, this.cleanupTimeoutMs, this.orphans)
        this.releaseClosedContexts(direct)
        return
      }
      await closeMatchingResource(this.browsers, browser, "browser allocation", this.orphans)
    } catch (error) {
      this.admissionStopped = true
      throw error
    }
  }
  private reportDirectories(): Promise<string[]> {
    return Promise.all(
      Array.from(this.directories, (pending) => bounded(pending, "directory report").catch(String)),
    )
  }
  private async stopContexts(failures: unknown[]): Promise<void> {
    for (const owner of this.contexts) {
      try {
        await stopBrowserResource(this.contexts, owner, this.cleanupTimeoutMs, this.orphans)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  private releaseClosedContexts(owner: Owner<Browser>): void {
    // A known enclosing browser's confirmed closure proves only its own
    // contexts dead. An empty browser set proves nothing about an unresolved
    // independent persistent launch or a context with browser() === null.
    if (!owner.stopped) return
    for (const context of this.contexts) {
      if (context.parent !== owner) continue
      context.stopped = true
      this.contexts.delete(context)
    }
  }
  private async stopBrowsers(failures: unknown[]): Promise<void> {
    for (const owner of this.browsers) {
      try {
        await stopBrowserResource(this.browsers, owner, this.cleanupTimeoutMs, this.orphans)
      } catch (error) {
        failures.push(error)
      }
      this.releaseClosedContexts(owner)
    }
  }
  private async removePendingDirectory(pending: Promise<string>): Promise<void> {
    const path = await bounded(
      pending.catch(() => undefined),
      "directory allocation",
    )
    if (path) await this.removeDirectory(path)
  }
  private async removeDirectories(failures: unknown[]): Promise<void> {
    for (const pending of Array.from(this.directories)) {
      try {
        await this.removePendingDirectory(pending)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  private async cleanup(): Promise<void> {
    // Keep interruption armed until cleanup settles; the host queue remains
    // the outer kill fence if a native process cannot be confirmed stopped.
    const hardStop =
      this.interruption === "standalone"
        ? setTimeout(() => {
            console.error("Browser cleanup exceeded its 60-second fence")
            process.exit(1)
          }, 60000)
        : undefined
    const failures: unknown[] = []
    try {
      await this.stopContexts(failures)
      await this.stopBrowsers(failures)
      try {
        this.server?.stop(true)
      } catch (error) {
        failures.push(error)
      }
      if (!this.contexts.size && !this.browsers.size) await this.removeDirectories(failures)
      if (this.directories.size)
        console.error(
          "Retained owned directories for outer teardown",
          await this.reportDirectories(),
        )
      if (failures.length)
        throw new SerializableAggregateError(failures, "Browser runner cleanup failed")
    } finally {
      this.restoreTmp()
      clearTimeout(hardStop)
      clearTimeout(this.deadline)
      if (this.interruption === "standalone")
        for (const signal of SIGNALS) process.removeListener(signal, this.interrupted)
    }
  }
  private get orphans(): OrphanWait {
    return { signal: this.teardown.signal }
  }
  /** Stops every owned resource. `signal` ends the wait for a browser's orphaned processes. */
  close(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) this.teardown.abort(signal.reason)
    else signal?.addEventListener("abort", () => this.teardown.abort(signal.reason), { once: true })
    return (this.cleaning ??= this.cleanup())
  }
}
export async function browserBundle(path: string): Promise<Blob> {
  const build = await Bun.build({ entrypoints: [path], target: "browser" })
  if (!build.success) throw new AggregateError(build.logs, `Browser bundle failed: ${path}`)
  return build.outputs[0]!
}
