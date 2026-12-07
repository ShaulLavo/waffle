import { createRuntime } from "../../runtime.js";
import { TTY, TTY_SCENARIOS } from "./tty-paths.js";

export type TtyGuests = Record<string, Uint8Array<ArrayBuffer>>;

export interface TtyRunOptions {
  readonly guests: TtyGuests;
  readonly fsWorker: string | URL;
  readonly processOwnerWorker?: string | URL;
  readonly preview1Worker: string;
}

export type TtyReports = Record<string, readonly number[]>;

async function runScenario(path: string, options: TtyRunOptions): Promise<number[]> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      ...(options.processOwnerWorker ? { processOwner: options.processOwnerWorker } : {}),
    },
    filesystem: { storage: "memory" },
  });
  try {
    runtime.registerAdapter("tty-test", async (context, service) =>
      service.launchWorker(context, {
        worker: options.preview1Worker,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    for (const [program, source] of Object.entries(options.guests)) {
      runtime.registerProgram(program, { adapter: "tty-test", source });
      await runtime.filesystem.writeFile(program, source, { mode: 0o755 });
    }
    const { exit, stdout, stderr } = await runtime.run(path, [], {
      stdout: { limitBytes: 4096 },
      stderr: { limitBytes: 4096 },
    });
    if (exit?.kind !== "exited" || exit.code !== 0) {
      throw new Error(
        `${path} ended with ${JSON.stringify(exit)} stderr=${new TextDecoder().decode(stderr.bytes)}`,
      );
    }
    const bytes = stdout.bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: bytes.byteLength >> 2 }, (_, index) =>
      view.getInt32(index * 4, true),
    );
  } finally {
    await runtime.dispose();
  }
}

export async function runTtyScenarios(options: TtyRunOptions): Promise<TtyReports> {
  const reports: Record<string, number[]> = {};
  for (const path of TTY_SCENARIOS) reports[path] = await runScenario(path, options);
  return reports;
}

function expectEqual(found: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    found.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

export function ttyFailures(reports: TtyReports): string[] {
  const found: string[] = [];
  // duplex: [ptsBefore=44(ENOENT), ptsLive=0, masterKind=2, slaveKind=2, hasOk=1, rawByte=33('!'), rows=42, cols=132, sigwinch=28, childExit=0, sighup=1, ptsAfter=44(ENOENT)]
  expectEqual(found, "duplex", reports[TTY.duplex], [44, 0, 2, 2, 1, 33, 42, 132, 28, 0, 1, 44]);
  // ctrlc: [err=27(EINTR), sig=2(SIGINT), ioctlRc=0, firstByte=111('o'), childExit=0]
  expectEqual(found, "ctrlc", reports[TTY.ctrlc], [27, 2, 0, 111, 0]);
  // grandchild: [inheritedFlags=4, badExec=-44(ENOENT), cloexecErr=8(EBADF), afterFlags=0, 'g'=103, '\r'=13, childExit=0, eioErr=29(EIO)]
  expectEqual(found, "grandchild", reports[TTY.grandchild], [4, -44, 8, 0, 103, 13, 0, 29]);
  // poll: [nevents=1, ud=20(pipe), nevents=1, ud=10(tty), nbytes=0, flags=0, fionread=4, zeroRead=0, eofRead=0, lineRead=4]
  expectEqual(found, "poll", reports[TTY.poll], [1, 20, 1, 10, 0, 0, 4, 0, 0, 4]);
  return found;
}
