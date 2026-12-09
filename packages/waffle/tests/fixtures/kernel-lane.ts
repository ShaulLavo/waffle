import { Wasi } from "../../core/wasi.js";
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { guestFunction } from "./publication-wasm.js";

/** One started guest instance whose Wasi reaches the fs kernel over `connection`'s lane. */
export interface KernelLane {
  readonly fs: VfsRuntimeClient;
  readonly wasi: Wasi;
  readonly memory: WebAssembly.Memory;
  call(name: string, ...args: (number | bigint)[]): number;
  dispose(): void;
}

/** Instantiate and start `module` over a fresh Wasi on `connection`, with `/` preopened. */
export function createKernelLane(
  connection: { readonly client: VfsConnection; dispose(): void },
  module: WebAssembly.Module,
): KernelLane {
  const fs = new VfsRuntimeClient(connection.client);
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const instance = new WebAssembly.Instance(module, wasi.imports(module));
  wasi.start(instance);
  return {
    fs,
    wasi,
    memory,
    call: (name, ...args) => guestFunction(instance, name)(...args),
    dispose() {
      try {
        wasi.descriptors.dispose();
      } finally {
        fs.dispose();
        connection.dispose();
      }
    },
  };
}
