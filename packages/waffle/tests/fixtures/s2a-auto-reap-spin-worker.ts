import { waitIdDirectory } from "../../proc/abi/waitid.js";
import { ProcessErrno, ProcessError, WaitIdOptions, WaitIdType } from "../../proc/types.js";

interface SpinMessage {
  readonly directory: SharedArrayBuffer;
  readonly parentPid: number;
  readonly childPid: number;
  readonly control: SharedArrayBuffer;
}

const SPIN_READY = 0;
const SPIN_STOP = 1;
const SPIN_ITERATIONS = 2;
const SPIN_SAW_CHILD = 3;
const SPIN_SAW_ECHILD = 4;
const SPIN_UNEXPECTED_ERRNO = 5;

declare const self: {
  onmessage: (event: MessageEvent<SpinMessage>) => void;
  postMessage(message: unknown): void;
};

self.onmessage = ({ data }) => {
  const words = new Int32Array(data.control);
  Atomics.store(words, SPIN_READY, 1);
  Atomics.notify(words, SPIN_READY);

  let iterations = 0;
  let sawChild = 0;
  let sawEchild = 0;
  let unexpectedErrno = 0;

  while (Atomics.load(words, SPIN_STOP) === 0) {
    iterations++;
    try {
      const res = waitIdDirectory(
        data.directory,
        data.parentPid,
        WaitIdType.P_PID,
        data.childPid,
        WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
        () => data.parentPid,
        () => {},
      );
      if (res && res.pid !== 0) {
        sawChild++;
        break;
      }
    } catch (error) {
      if (error instanceof ProcessError && error.errno === ProcessErrno.CHILD) {
        sawEchild++;
        break;
      }
      unexpectedErrno = error instanceof ProcessError ? error.errno : -1;
      break;
    }
  }

  Atomics.store(words, SPIN_ITERATIONS, iterations);
  Atomics.store(words, SPIN_SAW_CHILD, sawChild);
  Atomics.store(words, SPIN_SAW_ECHILD, sawEchild);
  Atomics.store(words, SPIN_UNEXPECTED_ERRNO, unexpectedErrno);
  self.postMessage({ iterations, sawChild, sawEchild, unexpectedErrno });
};
