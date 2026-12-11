import {
  directoryLogicalMembers,
  directoryState,
  findDirectoryProcess,
  isCollectedProcess,
  type DirectoryHandle,
} from "../directory.js"
import { arrayAppend } from "../intrinsics.ts"
import { readOutcome, readOutcomeLocalSignal, type OutcomeWord } from "../outcome.js"
import { signalDisposition, SignalDisposition, terminateSignal } from "../signals.js"
import type { ProcessKind } from "../types.js"

/** A handler pointer in the leader's memory has no meaning in a member's memory. */
export function memberDisposition(
  handle: DirectoryHandle,
  logicalPid: number,
  signal: number,
): number {
  const leader = findDirectoryProcess(handle, logicalPid)
  if (!leader) return SignalDisposition.DEFAULT
  try {
    if (signalDisposition(leader.signals.signalState, signal) === SignalDisposition.IGNORE)
      return SignalDisposition.IGNORE
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
  return SignalDisposition.DEFAULT
}

/** True when another live logical member (optionally restricted to `"process"` leaders) exists. */
export function hasLiveDirectoryLeader(
  directory: SharedArrayBuffer,
  logicalPid: number,
  excludePid: number,
  onlyLeader = true,
): boolean {
  const members = directoryLogicalMembers(directory, logicalPid)
  for (let index = 0; index < members.length; index++) {
    const member = members[index]!
    if (member.pid === excludePid || (onlyLeader && member.processKind !== "process")) continue
    try {
      if (readOutcome(member.signals.outcome) === null) return true
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  return false
}

/** Terminate live logical siblings unless `self` is a thread with an atomic row-local signal. */
export function terminateDirectorySiblings(
  self: DirectoryHandle,
  logicalPid: number,
  selfKind: ProcessKind,
  signal: number,
): number[] {
  let selfOutcome: OutcomeWord
  try {
    selfOutcome = directoryState(self).signals.outcome
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return []
  }
  try {
    if (selfKind === "thread" && readOutcomeLocalSignal(selfOutcome)) return []
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return []
  }
  const members = directoryLogicalMembers(self.directory, logicalPid)
  const signaled: number[] = []
  for (let index = 0; index < members.length; index++) {
    const member = members[index]!
    if (member.pid === self.pid) continue
    try {
      if (readOutcome(member.signals.outcome) !== null) continue
      if (terminateSignal(member.signals, signal)) arrayAppend(signaled, member.pid)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  return signaled
}
