import { objectFreeze } from "../../proc/intrinsics/core.ts";
import { taskLessLockOwner } from "../locks.js";

/**
 * A filesystem context is named by its context key. The process owner's task id rides on it
 * for process identity (`/proc`) and POSIX lock ownership only (I14).
 */

/** `taskPid` of a context that runs for no owner task: the host root or an embedder identity. */
export const NO_TASK = 0;

/** The owner task a new context runs for: an owner-issued pid. */
export interface TaskBinding {
  readonly taskPid: number;
}

export const NO_TASK_BINDING: TaskBinding = objectFreeze({ taskPid: NO_TASK });

/**
 * The POSIX record lock owner of a context: its task, which keeps its locks across exec (I5,
 * I14). A context with no task owns its locks alone, under a negative key no task id can take.
 */
export function lockOwnerOf(context: number, taskPid: number): number {
  return taskPid === NO_TASK ? taskLessLockOwner(context) : taskPid;
}

const TASK_MASK = 0xffff_ffffn;

/** One authority-lane word carrying `binding`'s task pid, 0 for none. */
export function packTaskBinding(binding: TaskBinding | undefined): bigint {
  if (!binding) return 0n;
  return BigInt(binding.taskPid >>> 0);
}

/** The binding a lane word carries, or none when its task is `NO_TASK`. */
export function unpackTaskBinding(word: bigint): TaskBinding | undefined {
  const taskPid = Number(word & TASK_MASK);
  return taskPid === NO_TASK ? undefined : { taskPid };
}
