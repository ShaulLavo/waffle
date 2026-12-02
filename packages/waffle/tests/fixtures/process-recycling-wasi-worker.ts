import { startTestVfsWorker } from "../vfs-test-fs.js";
import { wasiWorkerCases } from "./process-recycling-wasi-cases.js";

export type WasiWorkerReply =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

function failure(error: unknown): WasiWorkerReply {
  if (!(error instanceof Error)) return { ok: false, error: String(error) };
  // Only V8 repeats the message in `stack`.
  return { ok: false, error: `${error.message}\n${error.stack ?? ""}` };
}

function runCase(label: string): WasiWorkerReply {
  const selected = wasiWorkerCases.find((entry) => entry.label === label);
  if (!selected) return { ok: false, error: `Unknown WASI worker case ${label}` };
  try {
    selected.run();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

self.onmessage = async ({ data }: MessageEvent<{ readonly label: string }>) => {
  // The cases block in Atomics.wait, which would keep a nested test filesystem Worker from starting.
  await startTestVfsWorker();
  self.postMessage(runCase(data.label));
};
