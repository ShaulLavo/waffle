// Runs built libc fixtures as programs whose launches carry chosen egress records.
// tooling/test-wasi-libc.ts builds the fixtures into `WAFFLE_LIBC_FIXTURES`.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NetworkEgress } from "../browser/net/outbound.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { ProcessHandle } from "../proc/types.js";
import { createRuntime, type ProcessService, type RuntimeProcessContext } from "../runtime.js";

const decoder = new TextDecoder();
const OUTPUT_LIMIT = 4096;
const RUN_DEADLINE_MS = 60_000;

export type LibcRuntime = ReturnType<typeof createRuntime>;

export interface Launcher {
  /** Program path to register, the fixture it runs, and the record its launch carries. */
  readonly path: string;
  readonly fixture: string;
  readonly egress?: NetworkEgress;
  /** The launch waits for this, so a test can change the parent first. */
  readonly before?: () => Promise<void>;
  /** A second launch of the same process with this record, which the page must refuse. */
  readonly duplicate?: NetworkEgress;
}

function launchRequest(context: RuntimeProcessContext) {
  return {
    module: context.module,
    args: context.request.argv,
    env: context.request.env,
    interruptible: context.interruptible,
  };
}

async function launch(
  launcher: Launcher,
  worker: string,
  context: RuntimeProcessContext,
  service: ProcessService,
): Promise<ProcessHandle> {
  await launcher.before?.();
  const request = launchRequest(context);
  const handle = await service.launchWorker(context, {
    worker,
    ...(launcher.egress ? { networkEgress: launcher.egress } : {}),
    request,
  });
  if (!launcher.duplicate) return handle;
  const refused = Promise.resolve()
    .then(() =>
      service.launchWorker(context, {
        worker,
        networkEgress: launcher.duplicate,
        request,
      }),
    )
    .then(
      () => false,
      () => true,
    );
  expect(await refused).toBe(true);
  return handle;
}

/** Register each launcher's program in a fresh runtime, run `run`, then dispose the runtime. */
export async function withLibcRuntime(
  fixtures: string,
  launchers: readonly Launcher[],
  run: (runtime: LibcRuntime) => Promise<void>,
  onBroker?: (broker: BrowserProcessBroker) => void,
): Promise<void> {
  const runtime = createRuntime({
    processHost: (options) => {
      const created = new BrowserProcessBroker(options);
      onBroker?.(created);
      return created;
    },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      notification: new URL("../browser/notification-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  });
  const worker = new URL("../browser/preview1-worker.ts", import.meta.url).href;
  try {
    for (const launcher of launchers) {
      const source = new Uint8Array(readFileSync(join(fixtures, launcher.fixture)));
      const adapter = `egress:${launcher.path}`;
      runtime.registerAdapter(adapter, (context, service) =>
        launch(launcher, worker, context, service),
      );
      runtime.registerProgram(launcher.path, { adapter, source });
      await runtime.filesystem.writeFile(launcher.path, source, { mode: 0o755 });
    }
    await run(runtime);
  } finally {
    await runtime.dispose();
  }
}

/** Run `path` to a clean exit with empty stderr and return its stdout. */
export async function runOk(
  runtime: LibcRuntime,
  path: string,
  args: readonly string[],
  onStdout?: (text: string) => void,
): Promise<string> {
  let seen = "";
  const onChunk = (bytes: Uint8Array): undefined => {
    seen += decoder.decode(bytes);
    onStdout?.(seen);
  };
  const { exit, stdout, stderr } = await runtime.run(path, Array.from(args), {
    stdout: { limitBytes: OUTPUT_LIMIT, onChunk },
    stderr: { limitBytes: OUTPUT_LIMIT },
    deadlineMs: RUN_DEADLINE_MS,
  });
  expect(decoder.decode(stderr.bytes)).toBe("");
  expect(exit).toMatchObject({ kind: "exited", code: 0 });
  return decoder.decode(stdout.bytes);
}

/** A stdout watcher that calls `release` once the output contains `text`. */
export function releaseWhen(text: string, release: () => void): (seen: string) => void {
  return (seen) => {
    if (seen.includes(text)) release();
  };
}
