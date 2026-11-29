import {
  attachTerminal,
  attachTerminalInput,
  createTerminalInputPolicy,
} from "../runtime-terminals.js";
import type { RuntimeWorkerRequest, WorkerExecutor } from "../worker.js";
import { isSharedArrayBuffer } from "../../proc/intrinsics/host.js";

export function terminalPreview1Executor(
  executor: WorkerExecutor,
  request: RuntimeWorkerRequest,
  context: unknown,
  input: unknown,
): WorkerExecutor {
  let attachment: ReturnType<typeof attachTerminal> | undefined;
  return {
    ...executor,
    setup({ checkActive }) {
      const process = request.runtimeProcess;
      if (!process || context === undefined || !isSharedArrayBuffer(input))
        throw new TypeError("Preview 1 terminal context and shared input are required together");
      const policy = createTerminalInputPolicy({ input: attachTerminalInput(input) });
      attachment = attachTerminal({ context, process, checkActive, policy });
      const ready = attachment.ready();
      if (ready.kind === "error") throw new Error(`Terminal attachment failed: ${ready.code}`);
    },
    resolveTerminal: (target) => (target === 0 ? attachment?.resolve(0) : undefined),
    spawnData: () =>
      attachment ? { terminalContext: attachment.inherit(), terminalInput: input } : {},
    beforeFinish: () => attachment?.dispose(),
  };
}
