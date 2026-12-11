import { realpathSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"

/** The longest real path a browser's TMPDIR may have: longer ones break its socket paths. */
export const BROWSER_TMPDIR_MAX_BYTES = 48

/** The prefix `BrowserRunnerLifecycle` gives the browser TMPDIR it makes under its root. */
export const RUNNER_TMP_PREFIX = "w-"

/** The short POSIX temporary directory. On macOS it is a link to `/private/tmp`. */
export const SHORT_TEMPORARY_DIRECTORY = "/tmp"

/**
 * The longest real path a scratch root may have when a browser TMPDIR is made under it with
 * `mkdtemp(<root>/<prefix>)`, which adds a separator, the prefix and six random characters.
 */
export function scratchRootMaxBytes(prefix: string): number {
  return BROWSER_TMPDIR_MAX_BYTES - Buffer.byteLength(`/${prefix}XXXXXX`, "utf8")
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
export function defaultScratchRoot(
  prefix: string,
  { env = process.env, temporary = tmpdir, realpath = realpathSync }: ScratchRootSources = {},
): string {
  const chosen = env.STORAGE_SCRATCH_ROOT
  if (chosen !== undefined) return chosen
  const system = temporary()
  return fitsUnder(system, prefix, realpath) ? system : SHORT_TEMPORARY_DIRECTORY
}

function fitsUnder(root: string, prefix: string, realpath: (path: string) => string): boolean {
  try {
    return Buffer.byteLength(realpath(root), "utf8") <= scratchRootMaxBytes(prefix)
  } catch {
    return false
  }
}

/**
 * Rejects when `scratch`, a browser TMPDIR made under `root` with `prefix`, is over the limit. The
 * message names `STORAGE_SCRATCH_ROOT` when the caller passed no root, else the caller's root.
 */
export async function checkBrowserTmpdir(
  scratch: string,
  root: string | undefined,
  prefix: string,
): Promise<void> {
  const real = await realpath(scratch)
  const bytes = Buffer.byteLength(real, "utf8")
  if (bytes <= BROWSER_TMPDIR_MAX_BYTES) return
  const budget = scratchRootMaxBytes(prefix)
  const remedy =
    root === undefined
      ? `set STORAGE_SCRATCH_ROOT to a directory whose real path has at most ${budget} bytes`
      : `the scratch root ${root} is too long; its real path may have at most ${budget} bytes`
  throw new Error(
    `Browser scratch ${real} is ${bytes} bytes, over the ${BROWSER_TMPDIR_MAX_BYTES}-byte browser TMPDIR limit: ${remedy}`,
  )
}
