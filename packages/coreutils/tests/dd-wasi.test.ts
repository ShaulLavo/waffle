import assert from "node:assert/strict";
import { test } from "bun:test";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { PipeErrno, type PipeEndpoint } from "@waffle-os/runtime/adapter/host";
import {
  withProgramAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
  type LaunchRequest,
} from "../../../tools/family-acceptance.ts";
import { sha256 } from "../../../tools/native-program-oracle.ts";
import {
  departedThreads,
  ownedThreads,
  threadBaseline,
} from "../../../tools/thread-diagnostics.ts";
import { coreutils } from "../src/index.ts";
import {
  DdDestination,
  ddInputs,
  ddOutput,
  ddRecording,
  ddSummary,
  type DdCase,
  type DdObservation,
} from "./helpers/dd-cases.ts";

const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url);
const directory = "/workspace/dd";
const stderrPath = `${directory}/stderr`;
const OUTPUT_READ_LIMIT = 16 * 1024 * 1024;
const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_FILESTAT_GET = 1n << 21n;
const RIGHT_POLL_FD_READWRITE = 1n << 27n;
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

type Recorded = DdCase & DdObservation;

const launch = (recorded: Recorded, stdin: number, stderr = 2): LaunchRequest => ({
  executable: "/usr/bin/dd",
  argv: ["dd"].concat(recorded.args),
  cwd: directory,
  env: { PATH: "/usr/bin:/bin" },
  fds: [
    { child: 0, parent: stdin },
    { child: 1, parent: 1 },
    { child: 2, parent: stderr },
  ],
});

async function seedInputs(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp(directory);
  for (const [name, content] of Object.entries(ddInputs()))
    await session.filesystem.writeFile(`${directory}/${name}`, content);
}

/** The bytes dd wrote: its output file, or the standard output the session captured. */
async function written(
  session: FamilyAcceptanceSession,
  recorded: Recorded,
  stdout: Uint8Array,
): Promise<Uint8Array> {
  if (recorded.destination === DdDestination.Stdout) return stdout;
  const output = `${directory}/${ddOutput}`;
  const bytes = await session.filesystem.readFile(output, { maxBytes: OUTPUT_READ_LIMIT });
  assert.ok(bytes, `${recorded.name}: dd wrote no ${output}`);
  return bytes;
}

/** Same bytes, status and final record counts as native dd; progress text is not compared. */
function expectNative(
  recorded: Recorded,
  exit: Execution["exit"],
  output: Uint8Array,
  stderr: string,
) {
  assert.equal(exit.kind, "exited", recorded.name);
  assert.equal(exit.code, recorded.status, stderr);
  assert.equal(output.length, recorded.outputBytes, recorded.name);
  assert.equal(sha256(output), recorded.outputSha256, recorded.name);
  // The progress thread prints these counts after the copy, and dd joins it before exiting.
  assert.deepEqual(ddSummary(stderr), recorded.summary, recorded.name);
}

async function fileCase(session: FamilyAcceptanceSession, runtime: Runtime, recorded: Recorded) {
  await session.filesystem.remove(`${directory}/${ddOutput}`);
  const baseline = threadBaseline(runtime);
  const stdin = session.filledPipe("");
  try {
    const result = await session.exec(launch(recorded, stdin));
    const output = await written(session, recorded, result.stdout);
    expectNative(recorded, result.exit, output, decoder.decode(result.stderr));
  } finally {
    session.descriptors.close(stdin);
  }
  assert.equal(departedThreads(runtime, baseline).tids.length, recorded.threads, recorded.name);
}

async function writeAll(writer: PipeEndpoint, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writer.tryWrite([bytes.subarray(offset)]);
    if (count === -PipeErrno.AGAIN) {
      await writer.waitWritable();
      continue;
    }
    assert.ok(count > 0, `pipe write failed: ${count}`);
    offset += count;
  }
}

/**
 * dd's threads start while it waits on an empty pipe, and none outlives the process. Its stderr
 * goes to a file, because a spawned program's output is not captured.
 */
async function pipedCase(session: FamilyAcceptanceSession, runtime: Runtime, recorded: Recorded) {
  await session.filesystem.remove(`${directory}/${ddOutput}`);
  const baseline = threadBaseline(runtime);
  const [reader, writer] = session.pipe();
  const stdin = session.descriptors.open(reader, PIPE_READ_RIGHTS, 0n);
  const stderr = await session.outputFile(stderrPath);
  try {
    const running = await session.spawn(launch(recorded, stdin, stderr));
    const started = await ownedThreads(runtime, baseline, recorded.threads);
    const input = ddInputs()[recorded.input];
    await writeAll(writer, typeof input === "string" ? encoder.encode(input) : input);
    writer.close?.();
    const exit = await running.exit;
    const departed = departedThreads(runtime, baseline);
    assert.equal(departed.pid, started.pid);
    assert.deepEqual(departed.tids.toSorted(), started.tids.toSorted());
    const text = await session.filesystem.readText(stderrPath);
    expectNative(recorded, exit, await written(session, recorded, new Uint8Array()), text ?? "");
  } finally {
    writer.close?.();
    session.descriptors.close(stdin);
    session.descriptors.close(stderr);
  }
}

async function ddMatchesNative(session: FamilyAcceptanceSession, runtime: Runtime) {
  await seedInputs(session);
  for (const recorded of ddRecording().cases) {
    const run = recorded.piped ? pipedCase : fileCase;
    await run(session, runtime, recorded);
  }
}

test("threaded uutils dd writes native bytes and joins its progress thread", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
    observeOperations: true,
  });
  try {
    await withProgramAcceptance(
      { runtime, workerUrl, packages: [coreutils.pick("dd")] },
      (session) => ddMatchesNative(session, runtime),
    );
  } finally {
    await runtime.dispose();
  }
}, 120_000);
