import { controlLoad } from "../control.js"
import { directoryState, isCollectedProcess } from "../directory.js"
import { readArbiter, ArbiterState } from "../directory/arbiter.js"
import { ProcessErrno, ProcessError } from "../types.js"
import { spawnError } from "../start-failure.js"
import { type OwnerControlType, OwnerPageType } from "./message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "./service.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"
import { serveExecCommit } from "./signals.js"
import type { OwnerThreadSpawns } from "./thread-spawns.js"

/** A delayed registration must not replace the recipient or reopen a sealed epoch. */
export function admitsMainImage(
  image: OwnerImage,
  row: ReturnType<typeof directoryState> | undefined,
): boolean {
  if (!row) return false
  const {
    generation,
    handle: { pid },
    root: { threads },
  } = image
  const current = threads?.mainImage(pid)
  if (current && !current.retired && current.epoch === generation) return false
  const admission = controlLoad(row.imageAdmission)
  if (admission === generation) return true
  return (
    admission === -(generation - 1) &&
    !threads?.epochLive(pid, generation - 1) &&
    controlLoad(row.execCommitted) !== 0 &&
    controlLoad(row.context) === image.contextKey
  )
}

/** Bind the receiving image key to this root and the exact generation it launched. */
export function execSeal(
  message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.EXEC_SEAL }>,
  root: OwnerRoot | undefined,
  image: OwnerImage | undefined,
  spawns: OwnerThreadSpawns | undefined,
): Extract<OwnerPageMessage, { type: typeof OwnerPageType.EXEC_SEALED }> {
  const { key, slot, pid, generation, id } = message
  const type = OwnerPageType.EXEC_SEALED
  const threads = root?.threads
  try {
    if (
      !image ||
      !threads ||
      image.retired ||
      image.root !== root ||
      image.handle.slot !== slot ||
      image.handle.pid !== pid ||
      image.generation !== generation
    )
      throw new ProcessError(ProcessErrno.SRCH, "unknown exec caller")
    threads.sealExec(image.handle, key, generation)
    spawns?.seal(threads, pid, generation)
    return { type, id, ok: true }
  } catch (error) {
    return { type, id, ok: false, errno: spawnError(error).errno }
  }
}

export function execCommit(
  message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.EXEC_COMMIT }>,
  root: OwnerRoot | undefined,
): Extract<OwnerPageMessage, { type: typeof OwnerPageType.EXEC_COMMITTED }> {
  const { id, slot, pid, generation, contextKey, guest } = message
  const type = OwnerPageType.EXEC_COMMITTED
  if (!root) return { type, id, ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  try {
    return { type, id, ...serveExecCommit(root, slot, pid, generation, contextKey, guest) }
  } catch (error) {
    return { type, id, ok: false, fatal: 0, errno: spawnError(error).errno }
  }
}

/** Keep a stopped job stopped across the gap before the successor joins the quorum. */
export function execHoldsMember(root: OwnerRoot, pid: number, generation: number): boolean {
  const members = root.jobControl.logicalMembers.get(pid)
  if (!members) return false
  for (const member of members.values()) {
    if (member.pid !== pid || member.generation !== generation) continue
    try {
      const row = directoryState({ directory: root.directory, pid, slot: member.slot })
      return readArbiter(row.signals.arbiter).kind === ArbiterState.EXECING
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  return false
}
