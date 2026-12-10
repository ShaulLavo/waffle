import { afterEach, expect, test } from "bun:test";
import type { ProgramRequest } from "../browser/process-broker/contracts.js";
import { createRuntime } from "../index.js";
import { createWorkerProcessTransport } from "../proc/worker-client.js";
import { ProcessErrno } from "../proc/types.js";
import { requestedImage } from "../vfs/kernel/image-record.js";
import type { FsContextTable } from "../vfs/kernel/process-table.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import type { CallerContext } from "../vfs/types.js";
import { KernelRequestType } from "../vfs/worker/protocol.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js";
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { inProcessOwner } from "./owner-page-helpers.js";
import { ownerVfsFixture } from "./owner-spawn-vfs-fixture.js";

// An adopted root runs the program its embedder names, so `/proc` names the root and every child
// it forks after that program, as Linux names a forked shell after the shell.
const SHELL: ProgramRequest = { executable: "/bin/sh", argv: ["sh", "-i"] };
const ROOT = 170;
const CHILD = 171;
const CHILD_TASK = 320;
const decoder = new TextDecoder();
const cleanups: (() => unknown)[] = [];
useGlobalWorkerRestore(afterEach);
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

const caller = (context: number): CallerContext => ({
  uid: 1000,
  gid: 1000,
  groups: [],
  contextKey: context,
  umask: 0o022,
});

async function kernelEnv(): Promise<KernelEnv> {
  const env = await createKernelEnv();
  cleanups.push(() => env.dispose());
  return env;
}

/** Adopt-and-commit `context` as a root through the kernel's page port. */
async function adoptInKernel(env: KernelEnv, context: number, program: ProgramRequest) {
  const txId = (await env.spawns.handle(
    {
      id: 0,
      type: KernelRequestType.INIT_PROCESS_CWD,
      context,
      caller: caller(context),
      cwd: "/",
      image: requestedImage(program.executable, program.argv),
    },
    0,
  )) as number;
  await env.spawns.handle({ id: 0, type: KernelRequestType.COMMIT_PROCESS_CWD, txId }, 0);
}

/** A runtime whose kernel runs in this process, so a test can read its context table. */
async function runtimeWithKernel() {
  const KernelWorker = kernelWorkerClass();
  const kernels: InstanceType<typeof KernelWorker>[] = [];
  cleanups.push(
    swapGlobalWorker(
      class extends KernelWorker {
        constructor() {
          super();
          kernels.push(this);
        }
      } as unknown as typeof Worker,
    ),
  );
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: "https://example.test/filesystem.js", processOwner: inProcessOwner().source },
  });
  cleanups.push(() => runtime.dispose());
  const service = await runtime.processes();
  const table = Reflect.get(kernels[0]!.kernel, "processTable") as FsContextTable;
  const transport = (identity: VfsIdentity) => {
    const created = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
      cwd: "/",
    });
    created.data = { filesystem: identity };
    return created;
  };
  return { runtime, service, table, transport };
}

test("adopting a root with a program gives the root's record that program's image", async () => {
  const fixture = await ownerVfsFixture({ rootProgram: SHELL });
  cleanups.push(() => fixture.dispose());
  const identity = (fixture.root.data as { filesystem: VfsIdentity }).filesystem;
  expect(fixture.processTable.requireProcess(identity.contextKey).image).toEqual(
    requestedImage(SHELL.executable, SHELL.argv),
  );
});

test("a fork child of an adopted root shows the root's name and argv", async () => {
  const env = await kernelEnv();
  await adoptInKernel(env, ROOT, SHELL);
  const root = env.attachGuest(caller(ROOT));
  const auth = await env.attachAuthority();
  await auth.kernel.forkEnterChild(root.laneId, CHILD, CHILD_TASK);

  // The owner publishes the child at its commit turn.
  await env.spawns.handle({ id: 0, type: KernelRequestType.PUBLISH_PROCESS, context: CHILD }, 0);
  const child = env.processTable.requireProcess(CHILD);
  expect(child.taskPid).toBe(CHILD_TASK);
  expect(decoder.decode(child.image!.comm)).toBe("sh");
  expect(decoder.decode(child.image!.cmdline)).toBe("sh\0-i\0");
});

test("adopting a record that already runs an image keeps that image", async () => {
  const env = await kernelEnv();
  const running = requestedImage("/bin/first", ["first"]);
  env.processTable.createProcess({ context: ROOT, caller: caller(ROOT), image: running });
  await adoptInKernel(env, ROOT, SHELL);
  expect(env.processTable.requireProcess(ROOT).image).toBe(running);
});

test("a malformed program fails the adoption before the kernel keeps any record", async () => {
  const { runtime, service, table, transport } = await runtimeWithKernel();
  for (const program of [
    { executable: "sh", argv: "sh" },
    { executable: "a\0b", argv: ["a"] },
    { executable: "sh", argv: ["sh", "-c\0x"] },
    { executable: "sh", argv: ["sh", 7] },
    { executable: 7, argv: [] },
  ]) {
    const identity = runtime.filesystem.createIdentity();
    await expect(
      service.adoptRuntimeRoot(transport(identity), {
        memory: [],
        program: program as unknown as ProgramRequest,
      }),
    ).rejects.toMatchObject({ errno: ProcessErrno.INVAL });
    expect(table.getProcess(identity.contextKey)).toBeUndefined();
  }
});

test("a failed adoption applies no image, so a retry can name another program", async () => {
  const { runtime, service, table, transport } = await runtimeWithKernel();
  // The embedder used the identity for filesystem calls first, so the kernel already keeps an
  // image-less record that the failed adoption must leave as it was.
  const identity = runtime.filesystem.createIdentity();
  const connection = runtime.filesystem.connect(identity);
  const guest = new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
  });
  cleanups.push(() => guest.close());
  expect(decoder.decode(await guest.getcwd())).toBe("/");
  await expect(
    service.adoptRuntimeRoot(transport(identity), {
      memory: [],
      program: { executable: "/bin/first", argv: ["first"] },
      get stop(): never {
        throw new Error("late failure");
      },
    }),
  ).rejects.toThrow("late failure");
  expect(table.requireProcess(identity.contextKey).image).toBeUndefined();

  await service.adoptRuntimeRoot(transport(identity), { memory: [], program: SHELL });
  expect(table.requireProcess(identity.contextKey).image).toEqual(
    requestedImage(SHELL.executable, SHELL.argv),
  );
});
