import { fatalInterrupt } from "../../interrupt/check";
import { Wasi } from "../../core/wasi";
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge";
import { InterruptWord, type InterruptShape } from "./interrupt-browser-loops";

export type InterruptWorkerRequest =
  | {
      kind: "loop";
      module: WebAssembly.Module;
      memory: WebAssembly.Memory;
      shape: InterruptShape;
      interrupt: import("../../proc/control.js").ControlCells;
      outcome: import("../../proc/outcome.js").OutcomeWord;
    }
  | {
      kind: "bun-build";
      module: WebAssembly.Module;
      interrupt: Int32Array;
      /** Page-prepared kernel lane holding /work/main.ts and /tmp. The page reads the output. */
      filesystem: VfsConnection;
    };
export interface BunBuildRun {
  ms: number;
  code: number;
  stdout: string;
  stderr: string;
}
export interface BunBuildSample extends BunBuildRun {
  outputBytes: number;
  checksum: number;
}
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<InterruptWorkerRequest>) => void;
  postMessage(message: unknown): void;
};
scope.onmessage = ({ data }: MessageEvent<InterruptWorkerRequest>) => {
  if (data.kind === "loop") {
    const words = new Int32Array(data.memory.buffer);
    try {
      const instance = new WebAssembly.Instance(data.module, {
        env: { memory: data.memory },
        runtime_proc: { __waffle_fatal: () => fatalInterrupt(data.outcome) },
      });
      scope.postMessage({ kind: "running" });
      (instance.exports[data.shape] as () => void)();
      Atomics.store(words, InterruptWord.returned, 1);
      scope.postMessage({ kind: "returned" });
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        Atomics.store(words, InterruptWord.trapped, 1);
        scope.postMessage({
          kind: "trapped",
          error: String(error),
          rescue: Atomics.load(words, InterruptWord.rescue),
        });
      } else scope.postMessage({ kind: "error", error: String(error) });
    }
    return;
  }
  const fs = new VfsRuntimeClient(data.filesystem);
  try {
    let stdout = "",
      stderr = "";
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const interrupted = () => Atomics.load(data.interrupt, 0);
    const wasi = new Wasi({
      args: ["bun", "build", "/work/main.ts", "--outfile", "/work/out.js"],
      env: { PWD: "/work", HOME: "/work", TMPDIR: "/tmp", NO_COLOR: "1" },
      fs,
      preopens: { "/": "/" },
      namespaces: { runtime_proc: { interrupted }, __interrupt: { interrupted } },
      sleep: (ms) => {
        Atomics.wait(sleeper, 0, 0, ms);
      },
      stdout: (bytes) => {
        stdout += new TextDecoder().decode(bytes);
      },
      stderr: (bytes) => {
        stderr += new TextDecoder().decode(bytes);
      },
    });
    const instance = new WebAssembly.Instance(data.module, wasi.imports(data.module));
    const started = performance.now(),
      code = wasi.start(instance),
      ms = performance.now() - started;
    scope.postMessage({ kind: "built", ms, code, stdout, stderr } satisfies BunBuildRun & {
      kind: string;
    });
  } catch (error) {
    scope.postMessage({
      kind: "error",
      error: error instanceof Error ? error.stack : String(error),
    });
  } finally {
    fs.dispose();
  }
};
