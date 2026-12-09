import { awaitStartPermit } from "../../core/control/park-lane.js";
import type { ControlCells } from "../../proc/control.js";
import { epochAdmits } from "../../proc/directory/arbiter.js";

/** An image's epoch: its process row's arbiter and image admission, and its own generation. */
export interface ImageEpoch {
  readonly row: {
    readonly signals: { readonly arbiter: ControlCells };
    readonly imageAdmission: ControlCells;
  };
  readonly generation: number;
}

/**
 * Park on the image's start permit in `lane`. A grant starts the image only when the image's own
 * read of its epoch still admits it: the owner checks the epoch and grants in two steps, and an
 * exit or exec seal can land between them. An image without a process row has no epoch to confirm.
 */
export function awaitImageStart(
  lane: SharedArrayBuffer,
  epoch: ImageEpoch | undefined,
  stopped: () => boolean,
): boolean {
  const admits = () =>
    !epoch || epochAdmits(epoch.row.signals.arbiter, epoch.row.imageAdmission, epoch.generation);
  return awaitStartPermit(lane, stopped, admits);
}
