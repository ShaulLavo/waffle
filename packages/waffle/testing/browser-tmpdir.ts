import { realpathSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** The longest real path a browser's TMPDIR may have: longer ones break its socket paths. */
export const BROWSER_TMPDIR_MAX_BYTES = 48

/** The prefix `BrowserRunnerLifecycle` gives the browser TMPDIR it makes under its root. */
export const RUNNER_TMP_PREFIX = "w-"

/** The random suffix `mkdtemp` adds, as the byte budgets count it. */
const MKDTEMP_SUFFIX = "XXXXXX"

/** The path a runner adds below its scratch root for the browser TMPDIR it makes there. */
export const RUNNER_TMPDIR_LAYOUT = `/${RUNNER_TMP_PREFIX}${MKDTEMP_SUFFIX}`

/** The short POSIX temporary directory. On macOS it is a link to `/private/tmp`. */
export const SHORT_TEMPORARY_DIRECTORY = "/tmp"

/**
 * The deepest path a suite makes below its scratch root down to a browser TMPDIR: a control's own
 * one-letter directory holding a runner's `w-XXXXXX`, as the GPU async controls' `g` and `f` do. A
 * host that hands a suite its scratch root, as the browser supervisor does, budgets for it.
 */
export const SUITE_TMPDIR_LAYOUT = `/x${RUNNER_TMPDIR_LAYOUT}`

/** The prefix of the scratch the browser supervisor makes under its root and hands to its suites. */
export const SUPERVISOR_TMP_PREFIX = "wb-"

/** The path from the browser supervisor's root down to its suites' deepest browser TMPDIR. */
export const SUPERVISED_TMPDIR_LAYOUT = `/${SUPERVISOR_TMP_PREFIX}${MKDTEMP_SUFFIX}${SUITE_TMPDIR_LAYOUT}`

/**
 * The longest real path a scratch root may have when a directory is made under it with
 * `mkdtemp(<root>/<prefix>)`, which adds a separator, the prefix and six random characters, and
 * the browser TMPDIR is that directory, or sits `layout` below it.
 */
export function scratchRootMaxBytes(prefix: string, layout = ""): number {
  return scratchParentMaxBytes(`/${prefix}${MKDTEMP_SUFFIX}${layout}`)
}

/** The longest real path a parent may have when the browser TMPDIR sits `layout` below it. */
function scratchParentMaxBytes(layout: string): number {
  return BROWSER_TMPDIR_MAX_BYTES - Buffer.byteLength(layout, "utf8")
}

/** Where the default scratch root reads its environment; tests inject each part. */
export interface ScratchRootSources {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly temporary?: () => string
  readonly realpath?: (path: string) => string
}

/**
 * The scratch root for a browser TMPDIR made with `prefix` when the caller names none:
 * `STORAGE_SCRATCH_ROOT` as given, else the system temporary directory when its real path
 * leaves room for the TMPDIR, else the short POSIX one. macOS's per-user temporary directory
 * is too long, so it gets `/tmp`.
 */
export function defaultScratchRoot(prefix: string, sources: ScratchRootSources = {}): string {
  return defaultRootWithin(scratchRootMaxBytes(prefix), sources)
}

/** Options for {@link scratchTemplate}. */
export interface ScratchTemplateOptions {
  /** The path from the new directory to the browser TMPDIR; empty when it is the TMPDIR. */
  readonly layout?: string
  /** The parent to use instead of the default. */
  readonly root?: string | undefined
  readonly sources?: ScratchRootSources
}

/**
 * The parent for paths that reach a browser TMPDIR at `layout` below it: `root` when given, else
 * the default scratch root with room for the whole layout.
 */
export function scratchParent(
  layout: string,
  { root, sources = {} }: Omit<ScratchTemplateOptions, "layout"> = {},
): string {
  return root ?? defaultRootWithin(scratchParentMaxBytes(layout), sources)
}

/**
 * The `mkdtemp` template for a directory that a browser TMPDIR is, or is made under at `layout`,
 * under `scratchParent`. A test directory handed to a runner as its scratch root takes
 * `RUNNER_TMPDIR_LAYOUT`.
 */
export function scratchTemplate(
  prefix: string,
  { layout = "", ...parent }: ScratchTemplateOptions = {},
): string {
  return join(scratchParent(`/${prefix}${MKDTEMP_SUFFIX}${layout}`, parent), prefix)
}

function defaultRootWithin(
  maxBytes: number,
  { env = process.env, temporary = tmpdir, realpath = realpathSync }: ScratchRootSources,
): string {
  const chosen = env.STORAGE_SCRATCH_ROOT
  if (chosen !== undefined) return chosen
  const system = temporary()
  return fitsWithin(system, maxBytes, realpath) ? system : SHORT_TEMPORARY_DIRECTORY
}

function fitsWithin(root: string, maxBytes: number, realpath: (path: string) => string): boolean {
  try {
    return Buffer.byteLength(realpath(root), "utf8") <= maxBytes
  } catch {
    return false
  }
}

/**
 * Rejects when `scratch`, made under `root` with `prefix`, leaves a browser TMPDIR over the limit:
 * the TMPDIR is `scratch` itself, or sits `layout` below it. The message names
 * `STORAGE_SCRATCH_ROOT` when the caller passed no root, else the caller's root.
 */
export async function checkBrowserTmpdir(
  scratch: string,
  root: string | undefined,
  prefix: string,
  layout = "",
): Promise<void> {
  const real = await realpath(scratch)
  const bytes = Buffer.byteLength(`${real}${layout}`, "utf8")
  if (bytes <= BROWSER_TMPDIR_MAX_BYTES) return
  const budget = scratchRootMaxBytes(prefix, layout)
  const remedy =
    root === undefined
      ? `set STORAGE_SCRATCH_ROOT to a directory whose real path has at most ${budget} bytes`
      : `the scratch root ${root} is too long; its real path may have at most ${budget} bytes`
  const below = layout ? ` with ${layout} below it` : ""
  throw new Error(
    `Browser scratch ${real}${below} is ${bytes} bytes, over the ${BROWSER_TMPDIR_MAX_BYTES}-byte browser TMPDIR limit: ${remedy}`,
  )
}
