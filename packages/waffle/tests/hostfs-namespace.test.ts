import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { makeHostScratch } from "./support/host-tree.js"

const HANG_CAP_MS = 60_000
const NAMESPACE_DIRS = [
  "root/sub",
  "root/ram",
  "root/A",
  "root/Abind",
  "root/L/M/loop",
  "root/rootbind",
  "other",
]
/** Mounts made in a private user and mount namespace, then the child run inside it. */
const MOUNT_SCRIPT = [
  'mount --bind "$1/other" "$1/root/sub"',
  'mount --bind "$1/other/file.txt" "$1/root/bound.txt"',
  'mount -t ramfs ramfs "$1/root/ram"',
  // A directory of the tree bound inside it, an ancestor bound below itself, and the root.
  'mount --bind "$1/root/A" "$1/root/Abind"',
  'mount --bind "$1/root/L" "$1/root/L/M/loop"',
  'mount --bind "$1/root" "$1/root/rootbind"',
  'echo ram > "$1/root/ram/r.txt"',
  'exec "$2" "$3" "$1"',
].join(" && ")

/** Unprivileged user namespaces are off on some hosts (Ubuntu's AppArmor default). */
const NAMESPACES =
  process.platform === "linux" && spawnSync("unshare", ["-Urm", "true"]).status === 0

test.skipIf(!NAMESPACES)(
  "real host submounts: binds are not crossed by default, ramfs never, ancestors never",
  () => {
    const scratch = makeHostScratch("waffle-hostfs-ns-")
    try {
      const base = scratch.path
      for (const dir of NAMESPACE_DIRS) mkdirSync(join(base, dir), { recursive: true })
      writeFileSync(join(base, "root/A/a.txt"), "a")
      writeFileSync(join(base, "root/bound.txt"), "")
      writeFileSync(join(base, "root/own.txt"), "own")
      writeFileSync(join(base, "other/file.txt"), "other")
      writeFileSync(join(base, "other/inner.txt"), "inner")
      const child = join(import.meta.dir, "fixtures/hostfs-namespace-child.ts")
      const ran = spawnSync(
        "unshare",
        ["-Urm", "sh", "-c", MOUNT_SCRIPT, "sh", base, process.execPath, child],
        { encoding: "utf8", timeout: HANG_CAP_MS },
      )
      expect(ran.stderr).toBe("")
      expect(ran.stdout).toBe("ok\n")
      expect(ran.status).toBe(0)
    } finally {
      scratch.remove()
    }
  },
  HANG_CAP_MS,
)
