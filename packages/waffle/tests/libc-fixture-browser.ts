import { createRuntime } from "../runtime.js";
import type { ProcessExit } from "../proc/types.js";

export interface LibcFixtureReport {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: ProcessExit | null;
}

const decoder = new TextDecoder();

/**
 * @browserEntry Runs a libc C fixture as an installed command on real Preview 1 Workers, from
 * the root directory of an in-memory filesystem.
 */
export async function runLibcFixture(
  name: string,
  source: Uint8Array,
  args: readonly string[] = [],
  extraPrograms: Readonly<Record<string, Uint8Array>> = {},
): Promise<LibcFixtureReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  });
  try {
    runtime.registerAdapter("libc-fixture", (context, service) =>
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
    const path = `/${name}`;
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
    runtime.registerProgram(path, { adapter: "libc-fixture", source });
    for (const [extraPath, extraBytes] of Object.entries(extraPrograms)) {
      await runtime.filesystem.writeFile(extraPath, extraBytes, { mode: 0o755 });
      runtime.registerProgram(extraPath, { adapter: "libc-fixture", source: extraBytes });
    }
    // A hang cap only; each fixture finishes in well under a second.
    const result = await runtime.run(path, Array.from(args), { deadlineMs: 60_000 });
    return {
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      exit: result.exit,
    };
  } finally {
    await runtime.dispose();
  }
}
