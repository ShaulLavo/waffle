import { DescriptorTable } from "../../core/descriptors.js";
import { ProcessABI } from "../../proc/abi.js";
import {
  WorkerProcessClient,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import { TestVfs } from "../vfs-test-fs.js";

export interface ExecAccessWorkerRequest {
  readonly transport: WorkerProcessTransport;
  readonly moduleBytes: Uint8Array;
  readonly calls: readonly { readonly path: string; readonly cwd: string }[];
  readonly installHandledSignal?: number;
  readonly readInterruptedAfter?: boolean;
}

export interface ExecAccessWorkerCallResult {
  readonly result: number;
  readonly interrupted: number;
  readonly pid: number;
}

const enc = new TextEncoder();
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ExecAccessWorkerRequest>) => void) | null;
  postMessage(message: unknown): void;
};

scope.onmessage = (event) => {
  const { transport, moduleBytes, calls, installHandledSignal, readInterruptedAfter } = event.data;
  const fs = new TestVfs();
  const descriptors = new DescriptorTable();
  const codec = {
    export() {
      throw new Error("query must not export descriptors");
    },
    import() {
      throw new Error("query must not import descriptors");
    },
    discard() {},
  };
  try {
    const client = new WorkerProcessClient({
      transport,
      descriptors,
      codec,
      postMessage: (message: WorkerProcessMessage) => {
        scope.postMessage({ kind: "runtime-proc", message });
      },
    });
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
    const abi = new ProcessABI({
      processIdentity: client.processIdentity,
      memory,
      fs,
      descriptors,
      pid: client.pid,
      service: client,
      signals: client.signals,
      wake: client.wake,
    });
    if (installHandledSignal !== undefined) {
      abi.imports.signal!(installHandledSignal, 2);
    }
    const mod = new WebAssembly.Module(new Uint8Array(moduleBytes));
    const instance = new WebAssembly.Instance(mod, { runtime_proc: abi.imports });
    const exports = instance.exports as Record<string, (...args: number[]) => number>;
    const put = (text: string, offset: number): number => {
      const bytes = enc.encode(text);
      new Uint8Array(memory.buffer).set(bytes, offset);
      return bytes.length;
    };
    const results: ExecAccessWorkerCallResult[] = [];
    for (const call of calls) {
      const pathLen = put(call.path, 1024);
      const cwdLen = put(call.cwd, 2048);
      const result = exports.exec_access!(1024, pathLen, 2048, cwdLen);
      const interrupted = readInterruptedAfter ? exports.interrupted!() : 0;
      results.push({ result, interrupted, pid: exports.getpid!() });
    }
    scope.postMessage({ kind: "done", results });
  } catch (error) {
    scope.postMessage({
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    descriptors.dispose();
    fs.close();
  }
};
