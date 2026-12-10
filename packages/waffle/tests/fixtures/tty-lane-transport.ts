import { ProcessError } from "../../core/control/errors.js";
import { parkLaneStopAck, ParkLaneWord } from "../../core/control/park-lane.js";
import { createJobStopController } from "../../browser/worker/job-stop.js";
import { ProcessErrno } from "../../proc/types.js";
import type { DirectoryHandle } from "../../proc/directory/state.js";
import { OwnerRequestLane } from "../../proc/owner/lane.js";
import type { OwnerControlMessage } from "../../proc/owner/service.js";
import { workerProcessState } from "../../proc/owner/worker-transport.js";
import { readOutcome } from "../../proc/outcome.js";
import { SignalClaim } from "../../proc/signals.js";
import { runOwnerTtyLaneBlocking } from "../../proc/tty/client.js";
import { createOwnerTtyTransport, type OwnerTtyTransport } from "../../proc/tty/endpoint.js";
import { TtyTableView } from "../../proc/tty/table.js";

/** The message the owner thread (`tty-owner-worker.ts`) answers once it handled the ones before. */
export const TTY_OWNER_ECHO = "echo";

/** A message the test sends the owner thread: a control message, or an echo after them. */
export type TtyOwnerMessage =
  | OwnerControlMessage
  | { readonly type: typeof TTY_OWNER_ECHO; readonly id: number };

/**
 * One image's owner request area and park lane, which a lane in any realm turns into its owner
 * terminal transport. Everything here crosses `postMessage`.
 */
export interface TtyLaneArea {
  /** The root's shared terminal table. */
  readonly table: SharedArrayBuffer;
  readonly lane: SharedArrayBuffer;
  readonly body: SharedArrayBuffer;
  readonly doorbell: SharedArrayBuffer;
  readonly fault: SharedArrayBuffer;
  /** The image's park lane: the owner wakes its park word as it answers. */
  readonly park: SharedArrayBuffer;
  /** The process's directory row, which both images share. */
  readonly process: DirectoryHandle;
  /** The process epoch the image was admitted to. */
  readonly generation: number;
  /**
   * One cell, non-zero once the image's epoch ended (the process exited or exec'd): the lanes'
   * owner waits end, as a guest's do when its image is no longer current.
   */
  readonly ended: SharedArrayBuffer;
}

/** How a lane's owner terminal transport treats a job stop. */
export interface OwnerTtyTransportOptions {
  /**
   * Park through a job stop, acknowledging it in the image's own park-lane word as its front-end
   * does. A lane the test thread drives leaves it off: parking would block the thread that sends
   * the continue.
   */
  readonly parkOnStop?: boolean;
}

/** The image's owner terminal transport: each request blocks until the owner answers it. */
export function ownerTtyTransport(
  area: TtyLaneArea,
  options: OwnerTtyTransportOptions = {},
): OwnerTtyTransport {
  const state = workerProcessState(area.process);
  const ended = new Int32Array(area.ended);
  const wake = new Int32Array(area.park, ParkLaneWord.PARK * Int32Array.BYTES_PER_ELEMENT, 1);
  // A guest's wait ends once its process has an outcome, as from a fatal signal, or its image is
  // no longer current.
  const checkAlive = () => {
    if (Atomics.load(ended, 0) !== 0) throw new ProcessError(ProcessErrno.SRCH, "epoch ended");
    if (readOutcome(state.signals.outcome)) {
      throw new ProcessError(ProcessErrno.SRCH, "process was killed");
    }
  };
  const jobStop = createJobStopController(area.doorbell, () => true, checkAlive);
  if (options.parkOnStop) {
    jobStop.bind(state.signals.jobStop, parkLaneStopAck(area.park), undefined, wake);
  }
  const context = {
    // Lane B runs a thread other than the process's main one.
    signalClaim: SignalClaim.PROCESS_WIDE,
    owner: {
      lane: area.lane,
      body: area.body,
      doorbell: area.doorbell,
      fault: area.fault,
      attachments: { postMessage() {} },
    },
    lane: new OwnerRequestLane({ lane: area.lane, body: area.body }, area.doorbell),
    admission: state.imageAdmission,
    generation: area.generation,
    wake,
    signals: state.signals,
    checkAlive,
    parkIfStopped: () => jobStop.parkWhileStopped(),
  };
  return createOwnerTtyTransport(new TtyTableView(area.table), (body, interruptible) =>
    runOwnerTtyLaneBlocking(context, body, interruptible),
  );
}
