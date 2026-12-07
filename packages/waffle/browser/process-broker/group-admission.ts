import {
  commitDirectoryAdmission,
  directoryAdmissionVersion,
  isCollectedProcess,
  isDirectoryAdmissionExhausted,
} from "../../proc/directory.js";
import { atomicsWaitAsync } from "../../proc/intrinsics/host.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";

/** Owns a single change watch per directory while group admission cannot close. */
export class GroupAdmission {
  readonly #watches = new Map<SharedArrayBuffer, Int32Array>();

  constructor(
    private readonly settled: (directory: SharedArrayBuffer) => boolean,
    private readonly onWake: () => void,
    private readonly report: (error: unknown) => void,
    private readonly provenClosed?: (directory: SharedArrayBuffer) => boolean,
  ) {}

  close(): void {
    for (const directory of this.#watches.keys()) this.cancelGroupAdmissionWatch(directory);
  }

  commit(directory: SharedArrayBuffer): boolean {
    if (this.provenClosed?.(directory)) {
      this.cancelGroupAdmissionWatch(directory);
      return true;
    }
    const wake = new Int32Array(directory, 4, 1);
    const seen = Atomics.load(wake, 0);
    try {
      const version = directoryAdmissionVersion(directory);
      if (!this.settled(directory)) {
        this.deferGroupAdmission(directory, wake, seen);
        return false;
      }
      if (isDirectoryAdmissionExhausted(version)) {
        this.cancelGroupAdmissionWatch(directory);
        return true;
      }
      commitDirectoryAdmission(directory, version);
      this.cancelGroupAdmissionWatch(directory);
      return true;
    } catch (error) {
      if (
        !(error instanceof ProcessError) ||
        (error.errno !== ProcessErrno.NOTSUP && !isCollectedProcess(error))
      )
        throw error;
      this.deferGroupAdmission(directory, wake, seen);
      return false;
    }
  }

  private deferGroupAdmission(directory: SharedArrayBuffer, wake: Int32Array, seen: number): void {
    if (this.#watches.has(directory)) return;
    this.#watches.set(directory, wake);
    const waiting = atomicsWaitAsync(wake, 0, seen);
    void Promise.resolve(waiting.value)
      .then(() => {
        if (this.#watches.get(directory) !== wake) return;
        this.#watches.delete(directory);
        this.onWake();
      })
      .catch((error) => this.report(error));
  }
  private cancelGroupAdmissionWatch(directory: SharedArrayBuffer): void {
    const wake = this.#watches.get(directory);
    if (!wake) return;
    this.#watches.delete(directory);
    Atomics.notify(wake, 0);
  }
}
