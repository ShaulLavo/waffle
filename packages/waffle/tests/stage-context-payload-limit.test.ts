import { ENXIO } from "../core/control/errno.js"
import { OpenAccess } from "../core/open-access.js"
import { afterEach, expect, test } from "bun:test"
import { ProcessErrno } from "../core/control/errors.js"
import type { StageFileAction } from "../vfs/kernel/process-table.js"
import { encodeStageContextPayload } from "../vfs/transport/authority-lane.js"
import { LANE_PAYLOAD_BYTES } from "../vfs/transport/lane-layout.js"
import type { CallerContext } from "../vfs/types.js"
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js"

// `posix_spawn` file actions travel to the filesystem kernel in one lane payload. A request that
// does not fit fails `E2BIG`, as Linux's `posix_spawn` does for an argument list too long, and
// stages no child context.

const PARENT = 40
const CHILD = 41
const caller: CallerContext = { contextKey: PARENT, uid: 0, gid: 0, umask: 0o022 }

const envs: KernelEnv[] = []
afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose()
})

/** The bytes `actions` encode to, measured in a buffer with room to spare. */
function encodedBytes(actions: readonly StageFileAction[]): number {
  return encodeStageContextPayload(actions, [], new Uint8Array(LANE_PAYLOAD_BYTES * 2))
}

/**
 * No-op `dup2` actions and one `chdir("/")` whose run of slashes pads the payload to exactly
 * `bytes + over` bytes.
 */
function actionsOfSize(fd: number, over: number, bytes = LANE_PAYLOAD_BYTES): StageFileAction[] {
  const keep: StageFileAction = { kind: "dup2", oldFd: fd, newFd: fd }
  const chdir = (slashes: number): StageFileAction => ({ kind: "chdir", path: "/".repeat(slashes) })
  const perKeep = encodedBytes([keep]) - encodedBytes([])
  const count = Math.floor((bytes - encodedBytes([chdir(1)])) / perKeep)
  const keeps: StageFileAction[] = Array.from({ length: count }, () => keep)
  const padding = bytes - encodedBytes(keeps.concat(chdir(1)))
  return keeps.concat(chdir(1 + padding + over))
}

test("file actions one byte past the lane payload fail E2BIG and stage nothing", async () => {
  const env = await createKernelEnv()
  envs.push(env)
  env.processTable.createProcess({ context: PARENT, caller, task: { taskPid: 7 } })
  const parent = env.attachGuest(caller)
  const fd = await parent.client.open("/f", { access: "readwrite", create: true })
  const auth = await env.attachAuthority()
  const stage = (actions: readonly StageFileAction[]) =>
    auth.kernel.stageContext({
      parentContext: PARENT,
      childContext: CHILD,
      task: { taskPid: 9 },
      actions,
    })

  const tooBig = actionsOfSize(fd, 1)
  expect(encodedBytes(tooBig)).toBe(LANE_PAYLOAD_BYTES + 1)
  await expect(stage(tooBig)).rejects.toMatchObject({ errno: ProcessErrno.TOOBIG })
  expect(env.processTable.getProcess(CHILD)).toBeUndefined()

  const fits = actionsOfSize(fd, 0)
  expect(encodedBytes(fits)).toBe(LANE_PAYLOAD_BYTES)
  await stage(fits)
  expect(env.processTable.requireProcess(CHILD).fds.get(fd)).toBeDefined()
})

test("a 60,046-byte stage still reaches the FIFO action without spending payload on suspension", async () => {
  const env = await createKernelEnv()
  envs.push(env)
  const parent = env.attachGuest(caller)
  await env.engine.createFifoNode(new TextEncoder().encode("/p"), caller, undefined, false, 0o666)
  const fd = await parent.client.open("/", { access: OpenAccess.READ, directory: true })
  const { kernel } = await env.attachAuthority()
  const fifo: StageFileAction = {
    kind: "open",
    targetFd: fd + 1,
    path: "/p",
    options: { access: OpenAccess.WRITE },
    cloexec: false,
    nonBlock: true,
  }
  const bytes = 60_046
  const prefix = actionsOfSize(fd, 0, bytes - (encodedBytes([fifo]) - encodedBytes([])))
  const actions = prefix.concat(fifo)
  expect(encodedBytes(actions)).toBe(bytes)
  const stage = kernel.stageSpawnContext(
    { parentContext: PARENT, childContext: CHILD, task: { taskPid: 9 }, actions },
    () => new AbortController().signal,
  )
  await expect(stage).rejects.toMatchObject({ errno: ENXIO })
  expect(env.processTable.getProcess(CHILD)).toBeUndefined()
})
