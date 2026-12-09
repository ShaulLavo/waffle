import { detachKernelDescriptors } from "./kernel-less-filesystem.js";
import {
  bootstrap,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../../browser/worker.js";
import { EACCES } from "../../core/wasi/constants.js";
import { ExecutableFormatError } from "../../proc/start-failure.js";
import { ProcessError } from "../../proc/types.js";
import { preview1CommandModule } from "./preview1-command.js";

export type StartFailureMode = "wasi-acces" | "enoexec" | "range-error" | "generic";

export interface StartFailureIntrinsicsRequest extends Omit<RuntimeWorkerRequest, "module"> {
  mode: StartFailureMode;
}

export interface StartFailureIntrinsicsMetrics {
  observed: number;
  entered: boolean;
}

export type StartFailureIntrinsicsMessage =
  | RuntimeWorkerMessage
  | { type: "finished"; metrics: StartFailureIntrinsicsMetrics }
  | { type: "fixture-error"; message: string };

const NativeRangeError = RangeError;

function createFailure(mode: StartFailureMode): Error {
  if (mode === "wasi-acces") return new ProcessError(EACCES, "denied before entry");
  if (mode === "enoexec") return new ExecutableFormatError("invalid executable before entry");
  if (mode === "range-error") return new NativeRangeError("startup allocation failed");
  return new Error("pre-entry failure");
}

function poisonGuestBuiltins(): () => number {
  let observed = 0;
  const denied = (): never => {
    observed++;
    throw new Error("guest-replaced builtin reached");
  };
  Array.prototype.find = denied;
  Array.prototype[Symbol.iterator] = denied;
  Object.keys = denied as unknown as typeof Object.keys;
  Object.hasOwn = denied as unknown as typeof Object.hasOwn;
  globalThis.RangeError = denied as unknown as RangeErrorConstructor;
  let findArmed = false;
  try {
    [1].find(() => true);
  } catch {
    findArmed = true;
  }
  let iterArmed = false;
  try {
    [1][Symbol.iterator]();
  } catch {
    iterArmed = true;
  }
  if (!findArmed || !iterArmed || observed !== 2)
    throw new Error("Array.prototype.find/iterator canaries did not arm");
  observed = 0;
  return () => observed;
}

async function execute(request: StartFailureIntrinsicsRequest): Promise<void> {
  let readObserved = () => 0;
  let entered = false;
  await bootstrap(
    { ...request, module: preview1CommandModule },
    {
      setup({ fs }) {
        detachKernelDescriptors(fs);
        fs.preopen = () => 1;
        fs.retain = (handle) => handle;
        fs.release = () => {};
      },
      instantiated() {
        readObserved = poisonGuestBuiltins();
        throw createFailure(request.mode);
      },
      run() {
        entered = true;
        return 0;
      },
    },
    {
      crossOriginIsolated: true,
      postMessage: (message) => self.postMessage(message),
    },
  );
  self.postMessage({
    type: "finished",
    metrics: { observed: readObserved(), entered },
  } satisfies StartFailureIntrinsicsMessage);
}

self.onmessage = ({ data }: MessageEvent<StartFailureIntrinsicsRequest>) => {
  self.onmessage = null;
  void execute(data).catch((error: unknown) =>
    self.postMessage({
      type: "fixture-error",
      message: error instanceof Error ? error.message : String(error),
    } satisfies StartFailureIntrinsicsMessage),
  );
};
