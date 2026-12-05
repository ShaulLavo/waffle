import { createRuntime } from "../runtime.js";
import type { ProcessExit } from "../proc/types.js";

export interface LibcProcessReport {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: ProcessExit | null;
}

const decoder = new TextDecoder();

/**
 * @browserEntry Runs the libc process fixture as an installed command on real Preview 1
 * Workers. The fixture spawns, execs and waits for copies of itself.
 */
export async function runLibcProcess(source: Uint8Array): Promise<LibcProcessReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  });
  try {
    runtime.registerAdapter("libc-process", (context, service) =>
      service.launchWorker(context, {
        worker: "/preview1-worker.js",
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    await runtime.filesystem.writeFile("/libc-process", source);
    runtime.registerProgram("/libc-process", { adapter: "libc-process", source });
    // A hang cap only; the fixture finishes in well under a second.
    const result = await runtime.run("/libc-process", [], { deadlineMs: 60_000 });
    return {
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      exit: result.exit,
    };
  } finally {
    await runtime.dispose();
  }
}
