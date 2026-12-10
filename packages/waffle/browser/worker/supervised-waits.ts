// The process front-end's supervised waits: `runtime_proc.__waffle_wait32/64`, which the interrupt
// rewriter puts in place of a threaded image's `memory.atomic.wait`. Loaded only for a module
// that imports them, so ordinary processes never fetch it.

import { parkLaneWaitCells } from "../../core/control/park-lane.ts";
import { createSupervisedWaitImports, type WaitLifecycle } from "../../interrupt/wait.ts";
import { ExecutableFormatError } from "../../proc/start-failure.ts";
import type { JobStopController } from "./job-stop.ts";

/** The image's own stop cells, as its job-stop controller binds them. */
export type WaitStopCells = Pick<
  JobStopController,
  "onFutexWaitEnter" | "onFutexWaitExit" | "isStopped" | "parkWhileStopped"
>;

/** What the waits need from the image that serves them. */
export interface SupervisedWaitImage {
  /** The image's private park lane: its wait cells hold the registration a waker reads. */
  readonly parkLane: SharedArrayBuffer;
  /** The guest's shared memory, once linking bound the imported `env.memory`. */
  memory(): WebAssembly.Memory | undefined;
  /** Nonzero once the process is terminal: the wait then traps instead of returning. */
  terminal(): number;
  readonly stop: WaitStopCells;
}

/**
 * Stop participation of a supervised wait. A sleeping waiter runs no guest code, so it
 * acknowledges any stop at once: its ack cell reads futex-parked, as a memory-group futex
 * wait's does, and the stop quorum counts it. A stop already published at entry keeps it awake
 * instead. A waiter woken while its image is stopped (by an application wake or a waker) parks on
 * the park word until continue, then returns as a spurious wake.
 */
export function waitStopLifecycle(stop: WaitStopCells): WaitLifecycle {
  return {
    registered: () => stop.onFutexWaitEnter(),
    cleared: () => stop.onFutexWaitExit(),
    resumed: () => {
      if (!stop.isStopped()) return false;
      stop.parkWhileStopped();
      return true;
    },
  };
}

/**
 * The image's `__waffle_wait32/64` imports. They are bound before instantiation, while the
 * imported memory is linked only with the other imports, so the first wait resolves it; a wait
 * can come no earlier than the start section, after linking.
 */
export function createFrontEndWaitImports(image: SupervisedWaitImage) {
  const cells = parkLaneWaitCells(image.parkLane);
  const lifecycle = waitStopLifecycle(image.stop);
  let waits: ReturnType<typeof createSupervisedWaitImports> | undefined;
  const bound = () => {
    if (waits) return waits;
    const memory = image.memory();
    if (!memory) throw new ExecutableFormatError("supervised wait before guest memory is bound");
    waits = createSupervisedWaitImports(memory, cells, image.terminal, lifecycle);
    return waits;
  };
  return {
    __waffle_wait32(address: number, expected: number, timeout: bigint, offset: number): number {
      return bound().__waffle_wait32(address, expected, timeout, offset);
    },
    __waffle_wait64(address: number, expected: bigint, timeout: bigint, offset: number): number {
      return bound().__waffle_wait64(address, expected, timeout, offset);
    },
  };
}
