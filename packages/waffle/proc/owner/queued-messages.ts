import { OwnerControlType } from "./message-types.js"
import type { OwnerControlMessage } from "./service.js"

/** A queued message that belongs to `root`, one of its images, or one of its pipes. */
export function namesRoot(message: OwnerControlMessage, root: number): boolean {
  const { type } = message
  if (type === OwnerControlType.ROOT) return message.key === root
  const image =
    type === OwnerControlType.IMAGE ||
    type === OwnerControlType.EXEC_COMMIT ||
    type === OwnerControlType.EXEC_SEAL
  const pipe = type === OwnerControlType.PIPE_REGISTER || type === OwnerControlType.PIPE_RETIRE
  const signal =
    type === OwnerControlType.SIGNAL_PID ||
    type === OwnerControlType.SIGNAL_JOB ||
    type === OwnerControlType.SIGNAL_TARGETS
  const tty =
    type === OwnerControlType.TTY_RETAIN_TRANSFER ||
    type === OwnerControlType.TTY_RELEASE_TRANSFER ||
    type === OwnerControlType.TTY_SESSION_LEADER_EXIT ||
    type === OwnerControlType.TTY_PROCESS_EXIT
  return (image || pipe || signal || tty) && message.root === root
}

/** An image registration: a process image's, or a thread image's under its main image. */
export function isImageRegistration(
  message: OwnerControlMessage,
): message is Extract<
  OwnerControlMessage,
  { readonly type: typeof OwnerControlType.IMAGE | typeof OwnerControlType.ADMIT_THREAD }
> {
  return message.type === OwnerControlType.IMAGE || message.type === OwnerControlType.ADMIT_THREAD
}

export function namesImage(message: OwnerControlMessage, key: number): boolean {
  if (isImageRegistration(message) || message.type === OwnerControlType.RETIRE_IMAGE)
    return message.key === key
  return message.type === OwnerControlType.PIPE_NOTICE && message.image === key
}

export function namesAnyImage(message: OwnerControlMessage, keys: ReadonlySet<number>): boolean {
  if (isImageRegistration(message) || message.type === OwnerControlType.RETIRE_IMAGE)
    return keys.has(message.key)
  return message.type === OwnerControlType.PIPE_NOTICE && keys.has(message.image)
}
