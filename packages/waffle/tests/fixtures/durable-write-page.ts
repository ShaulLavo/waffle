import {
  createRuntime,
  DurableWriteError,
  type DurableWriteReceipt,
  type FilesystemVersion,
  type Runtime,
} from "../../index.js";
import { FilesystemError } from "../../core/filesystem.js";

type SaveResult = DurableWriteReceipt | { code: string; typed: boolean } | { errno: number };
let runtime: Runtime;
let control: BroadcastChannel | undefined;
let generation: number | undefined;
let pending: boolean;
let chunkHeld = false;
const decoder = new TextDecoder();

async function save(write: () => Promise<DurableWriteReceipt>): Promise<SaveResult> {
  pending = true;
  try {
    return await write();
  } catch (error) {
    if (error instanceof DurableWriteError) return { code: error.code, typed: true };
    if (error instanceof FilesystemError) return { errno: error.errno };
    throw error;
  } finally {
    pending = false;
  }
}

const api = {
  async open(name: string, key?: string, workspace = false) {
    control = key === undefined ? undefined : new BroadcastChannel(`durable-write:${key}`);
    runtime = createRuntime({
      filesystem: {
        mode: "fast",
        whenBusy: workspace ? "wait" : "attach",
        workspace,
        name,
      },
      workers: { fs: key === undefined ? "/fs-worker.js" : `/durable-write-worker.js?key=${key}` },
    });
    await runtime.filesystem.stat("/");
  },
  async arm(kind: "hold" | "quota", text: string) {
    const armed = Promise.withResolvers<void>();
    generation = undefined;
    control!.onmessage = ({ data }) => {
      if (data.event === "armed") armed.resolve();
      if (data.event === "captured") generation = data.generation;
    };
    control!.postMessage({ kind, text });
    await armed.promise;
  },
  generation: () => generation,
  async holdUpload() {
    const armed = Promise.withResolvers<void>();
    chunkHeld = false;
    control!.onmessage = ({ data }) => {
      if (data.event === "armed") armed.resolve();
      if (data.event === "chunk-held") chunkHeld = true;
    };
    control!.postMessage("hold-upload");
    await armed.promise;
  },
  chunkHeld: () => chunkHeld,
  pending: () => pending,
  release: () => control!.postMessage("release"),
  save(path: string, text: string, exclusive = false) {
    return save(() => runtime.filesystem.writeFileDurable(path, text, { exclusive }));
  },
  saveRooted(path: string, text: string, version: FilesystemVersion) {
    return save(async () => {
      const root = await runtime.filesystem.bindRoot("/root");
      return root.writeFileDurable(path, text, { ifVersion: version });
    });
  },
  async rootedVersion(path: string) {
    const entry = await (await runtime.filesystem.bindRoot("/root")).stat(path);
    if (!entry) throw new Error(`Missing test file ${path}`);
    return entry.version;
  },
  async read(path: string) {
    const bytes = await runtime.filesystem.readFile(path);
    return bytes === undefined ? undefined : decoder.decode(bytes);
  },
  write: (path: string, text: string) => runtime.filesystem.writeFile(path, text),
  flush: () => runtime.filesystem.flush(),
  async dispose() {
    control?.close();
    await runtime.dispose();
  },
};

declare global {
  interface Window {
    durableWriteTest: typeof api;
  }
}
window.durableWriteTest = api;
