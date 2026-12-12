import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { makeHostScratch } from "./support/host-tree.js"

const HANG_CAP_MS = 60_000
const LAYER_DIRS = ["lower/d", "upper", "work", "merged", "outside"]
/** overlayfs makes this directory below its workdir with mode 000. */
const OVERLAY_WORK_DIR = "work/work"
const OWNER_ALL = 0o700
/**
 * An overlay of `lower` and `upper`, as a container's root is, mounted in a private user and
 * mount namespace. `userxattr` lets an unprivileged namespace mount it; like the kernel default,
 * it has no index, so each name of a copied-up hard link reports its own inode number.
 */
const OVERLAY_OPTIONS = "lowerdir=lower,upperdir=upper,workdir=work,userxattr"
const MOUNT_SCRIPT = `cd "$1" && mount -t overlay overlay -o ${OVERLAY_OPTIONS} merged`
const RUN_SCRIPT = `${MOUNT_SCRIPT} && exec "$2" "$3" "$1"`

/** A scratch tree with the overlay's layer directories, removed after `body`. */
function withLayers<T>(prefix: string, body: (base: string) => T): T {
  const scratch = makeHostScratch(prefix)
  try {
    for (const dir of LAYER_DIRS) mkdirSync(join(scratch.path, dir), { recursive: true })
    return body(scratch.path)
  } finally {
    const work = join(scratch.path, OVERLAY_WORK_DIR)
    if (existsSync(work)) chmodSync(work, OWNER_ALL)
    scratch.remove()
  }
}

/** Whether this host lets an unprivileged user and mount namespace mount an overlay. */
function overlaysMount(): boolean {
  if (process.platform !== "linux") return false
  return withLayers("waffle-hostfs-overlay-probe-", (base) => {
    const mounted = spawnSync("unshare", ["-Urm", "sh", "-c", MOUNT_SCRIPT, "sh", base])
    return mounted.status === 0
  })
}

test.skipIf(!overlaysMount())(
  "an overlay root: copy-up keeps every record, and link and rename report what the host did",
  () => {
    withLayers("waffle-hostfs-overlay-", (base) => {
      for (const name of ["renamed", "moved", "linked", "chmodded", "held"]) {
        writeFileSync(join(base, "lower", name), name)
      }
      writeFileSync(join(base, "lower/d/inner"), "inner")
      writeFileSync(join(base, "outside/secret.txt"), "SECRET")
      const child = join(import.meta.dir, "fixtures/hostfs-overlay-child.ts")
      const ran = spawnSync(
        "unshare",
        ["-Urm", "sh", "-c", RUN_SCRIPT, "sh", base, process.execPath, child],
        { encoding: "utf8", timeout: HANG_CAP_MS },
      )
      expect(ran.stderr).toBe("")
      expect(ran.stdout).toBe("ok\n")
      expect(ran.status).toBe(0)
    })
  },
  HANG_CAP_MS,
)
