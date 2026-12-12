import type { CallerContext } from "../../vfs/types.js"
import type { PipePublicationRegistryHandle, PipeSharedHandle } from "../pipes.js"
import type { TtyTransferRecord } from "../tty/controller.js"
import type { CommandPrograms } from "../types.js"
import type { OwnerControlType, OwnerPageType } from "./message-types.js"
import type { OwnerSignalTarget } from "./signals.js"
import type { OwnerLaunchPayload } from "./spawn.js"
import type { ThreadLaunchPayload } from "./thread-spawns.js"

/** Page to owner, on the owner Worker's own channel. */
export type ServiceControlMessage =
  | { readonly type: typeof OwnerControlType.DOORBELL; readonly doorbell: SharedArrayBuffer }
  | {
      readonly type: typeof OwnerControlType.KERNEL
      readonly lane: SharedArrayBuffer
      readonly epoch: number
      readonly port?: MessagePort
    }
  | { readonly type: typeof OwnerControlType.VFS_OWNER_LOST }
  | { readonly type: typeof OwnerControlType.KERNEL_STOPPED }
  | {
      readonly type: typeof OwnerControlType.ROOT
      readonly key: number
      readonly directory: SharedArrayBuffer
      /** The root's own row and the filesystem context its image runs in. */
      readonly slot: number
      readonly pid: number
      readonly contextKey: number
      readonly identity: SharedArrayBuffer
      readonly pipeRegistry: PipePublicationRegistryHandle
      readonly vfsAllocator: SharedArrayBuffer
      readonly machineId?: string
      readonly ttyTable?: SharedArrayBuffer
      readonly acknowledgeSignals?: boolean
      readonly fenceForkContexts?: boolean
    }
  | { readonly type: typeof OwnerControlType.RELEASE_ROOT; readonly key: number }
  | {
      readonly type: typeof OwnerControlType.EXEC_SEAL
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly generation: number
      readonly key: number
    }
  | {
      readonly type: typeof OwnerControlType.EXEC_COMMIT
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly generation: number
      readonly guest: boolean
      /** The successor's filesystem context key, bound to the row as the exec commits. */
      readonly contextKey: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_PID
      readonly id: number
      readonly root: number
      readonly pid: number
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_JOB
      readonly id: number
      readonly root: number
      readonly job: number
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_TARGETS
      readonly id: number
      readonly root: number
      readonly targets: readonly OwnerSignalTarget[]
      readonly signal: number
    }
  | {
      readonly type: typeof OwnerControlType.SIGNAL_ACK
      readonly id: number
      readonly ok: boolean
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_REGISTER
      readonly root: number
      readonly pipe: PipeSharedHandle
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_RETIRE
      readonly root: number
      readonly id: string
    }
  | {
      readonly type: typeof OwnerControlType.PIPE_NOTICE
      readonly image: number
      readonly seq: number
      readonly disposition: PipeNoticeDisposition
    }
  | {
      readonly type: typeof OwnerControlType.IMAGE
      readonly key: number
      readonly root: number
      readonly directory: SharedArrayBuffer
      readonly slot: number
      readonly pid: number
      readonly generation: number
      readonly contextKey: number
      readonly vfsLaneId?: number
      readonly caller: CallerContext
      readonly cgroup?: string
      readonly hostPrograms?: CommandPrograms
      readonly commandTransfer?: SharedArrayBuffer
      readonly hostCommand?: boolean
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
      readonly ttyTransfers?: readonly number[]
      readonly parkLane?: SharedArrayBuffer
      readonly kickPort?: MessagePort
    }
  | {
      /**
       * A secondary thread of the epoch `mainImage` belongs to, with its own owner request area
       * and park lane. It reaches the process's TTY holds through the main image's holder.
       */
      readonly type: typeof OwnerControlType.ADMIT_THREAD
      readonly key: number
      readonly mainImage: number
      /** The `thread-spawn` whose reservation the image binds (`ThreadLaunchPayload.ticket`). */
      readonly ticket: number
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
      readonly parkLane: SharedArrayBuffer
      readonly kickPort?: MessagePort
    }
  | { readonly type: typeof OwnerControlType.RETIRE_IMAGE; readonly key: number }
  /** Thread image `key` ran its start section: its `thread-spawn` caller gets the thread id. */
  | { readonly type: typeof OwnerControlType.THREAD_READY; readonly key: number }
  /** The page could not build the image for spawn `ticket`: the reservation is dropped. */
  | { readonly type: typeof OwnerControlType.THREAD_FAILED; readonly ticket: number }
  | {
      readonly type: typeof OwnerControlType.IMAGE_STOPPED
      readonly root: number
      readonly logicalPid: number
      readonly pid: number
      readonly generation: number
      /** The stopped image; absent when the member never launched one. */
      readonly key?: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_RETAIN_TRANSFER
      readonly id: number
      readonly root: number
      readonly imageKey: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_RELEASE_TRANSFER
      readonly root: number
      readonly transferId: number
    }
  | {
      /**
       * The fs kernel saw the process's last slot of terminal endpoint `endpointId` close in a
       * lane that did not release it (`EndpointHolds`): release the hold of the epoch whose
       * images run in fs context `contextKey`. An epoch that ended released its holds already.
       */
      readonly type: typeof OwnerControlType.TTY_RELEASE_HOLD
      readonly contextKey: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_SESSION_LEADER_EXIT
      readonly root: number
      readonly sessionId: number
    }
  | {
      readonly type: typeof OwnerControlType.TTY_PROCESS_EXIT
      readonly root: number
      readonly logicalPid: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_OPEN
      readonly id: number
      readonly root: number
      readonly cols: number
      readonly rows: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_WRITE
      readonly id: number
      readonly root: number
      readonly endpointId: number
      readonly bytes: Uint8Array
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_READ
      readonly id: number
      readonly root: number
      readonly endpointId: number
      readonly maxBytes: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_READ_CANCEL
      readonly id: number
      readonly root: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_RESIZE
      readonly root: number
      readonly endpointId: number
      readonly cols: number
      readonly rows: number
    }
  | {
      readonly type: typeof OwnerControlType.HOST_TTY_CLOSE
      readonly root: number
      readonly endpointId: number
    }
  | {
      readonly type: typeof OwnerControlType.CONFIRM_PROCESS
      readonly id: number
      readonly root: number
      readonly slot: number
      readonly pid: number
      readonly retire?: boolean
    }

/** The same main registration is installed after an ordinary launch or a successful restore. */
export type MainRegistration = Omit<
  Extract<ServiceControlMessage, { type: typeof OwnerControlType.IMAGE }>,
  "type"
>

/** accepted: registered, or already registered; closed: registered and retired at once. */
export type PipeNoticeDisposition = "accepted" | "closed" | "rejected"

/** Owner to page. */
export type ServicePageMessage =
  | { readonly type: typeof OwnerPageType.LAUNCH; readonly payload: OwnerLaunchPayload }
  | { readonly type: typeof OwnerPageType.THREAD_LAUNCH; readonly payload: ThreadLaunchPayload }
  | { readonly type: typeof OwnerPageType.REFUSED; readonly key: number; readonly id: number }
  | {
      readonly type: typeof OwnerPageType.FORK_DISPOSED
      readonly key: number
      readonly pid: number
    }
  | { readonly type: typeof OwnerPageType.IMAGE_SETTLED; readonly key: number }
  | { readonly type: typeof OwnerPageType.ROOT_RETIRED; readonly key: number }
  | { readonly type: typeof OwnerPageType.PIPE_RETIRED; readonly root: number; readonly id: string }
  | { readonly type: typeof OwnerPageType.FAULT; readonly message: string }
  | { readonly type: typeof OwnerPageType.KERNEL_RELEASED }
  | {
      readonly type: typeof OwnerPageType.EXEC_SEALED
      readonly id: number
      readonly ok: boolean
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.EXEC_COMMITTED
      readonly id: number
      readonly ok: boolean
      readonly fatal: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.SIGNAL_RESULT
      readonly id: number
      readonly ok: boolean
      readonly found: boolean
      readonly delivered: boolean
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.SIGNAL_NOTICE
      readonly root: number
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
      readonly signal: number
      readonly ack?: number
    }
  | {
      readonly type: typeof OwnerPageType.TTY_TRANSFER_RETAINED
      readonly id: number
      readonly ok: boolean
      readonly transfer?: TtyTransferRecord
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.PROCESS_CONFIRMED
      readonly id: number
      readonly root: number
      readonly pid: number
      readonly job: number
      readonly autoReaped: boolean
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_OPENED
      readonly id: number
      readonly ok: boolean
      readonly slot?: number
      readonly generation?: number
      readonly endpointId?: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_WRITTEN
      readonly id: number
      readonly ok: boolean
      readonly consumed: number
      readonly errno?: number
    }
  | {
      readonly type: typeof OwnerPageType.HOST_TTY_READ_REPLY
      readonly id: number
      readonly ok: boolean
      readonly bytes?: Uint8Array
      readonly eof?: boolean
      readonly errno?: number
    }
