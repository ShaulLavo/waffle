import { detachKernelDescriptors } from "./fixtures/kernel-less-filesystem.js";
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js";
import {
  assertDescriptorKinds,
  assertStdioKinds,
  assertPipeStdio,
} from "./fixtures/fd-kind-cases.js";
import { Wasi } from "../core/wasi.js";
import {
  createTestVfsPair as createFilesystemConnection,
  TestVfs as MemFS,
} from "./vfs-test-fs.js";
import { ProcessABI } from "../proc/abi.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { createWorkerPipeCodec, WorkerPipeHost } from "../proc/worker-pipes.js";
import type { PipePublicationRegistryHandle } from "../proc/pipes.js";
import {
  assertPipeFilestat,
  pipeFilestatModule,
  fdKindModule,
  pipeReadRights,
  pipeWriteRights,
  type PipeFilestatGuest,
} from "./fixtures/pipe-filestat-guest.js";
import { bootstrap, type RuntimeWorkerMessage } from "../browser/worker.js";
import { createOwnerCommits } from "./owner-harness.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

function childMessage(
  message: RuntimeWorkerMessage,
  done: { resolve(): void; reject(reason: Error): void },
): void {
  if (message.type === "error") done.reject(new Error(message.message));
  if (message.type !== "exit") return;
  if (message.code !== 0) {
    done.reject(new Error(`pipe filestat child exited ${message.code}`));
    return;
  }
  done.resolve();
}

/** Same guest and real child Worker run on Bun and all three browser engines. */
/**
 * A kernel-attached descriptor table makes synchronous lane calls, so a realm that cannot block
 * (a browser page's main thread) must refuse one up front, and a realm that can must accept it.
 */
function assertKernelTableMatchesRealm(fs: MemFS): void {
  let refused = false;
  try {
    const probe = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: {},
      stdout() {},
      stderr() {},
      sleep() {},
    });
    probe.descriptors.dispose();
  } catch (error) {
    if (!String(error).includes("needs a realm that can block")) throw error;
    refused = true;
  }
  if (refused === fs.descriptorControl!.canBlock()) {
    throw new Error(`kernel-attached table ${refused ? "refused" : "accepted"} in this realm`);
  }
}

export async function browserPipeFilestat(workerUrl = "/pipe-filestat-worker.js"): Promise<void> {
  const fs = new MemFS(),
    transport = createWorkerProcessTransport(),
    codec = createWorkerPipeCodec();
  assertKernelTableMatchesRealm(fs);
  // This parent guest runs on the calling thread, which may be a page that cannot block, so its
  // table stays guest-only. The child Worker below binds its inherited pipe ends to kernel slots.
  detachKernelDescriptors(fs);
  const processImports: Record<string, (...args: number[]) => number> = {};
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    namespaces: { runtime_proc: processImports },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  let child: WorkerProcessTransport | undefined;
  // The process owner commits the child; its launch never reaches a page, so this test owns
  // the child's pipe references below.
  const owner = createOwnerCommits(transport);
  // Guest pipes come from the root's pipe host, whose notices register them with the owner.
  const pipes = new WorkerPipeHost({
    transport,
    registry: (transport.data as { pipeRegistry: PipePublicationRegistryHandle }).pipeRegistry,
    notice: (handle) => owner.attachNotice(handle),
  });
  const service = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors: wasi.descriptors,
    codec,
    postMessage() {},
    processOwner: owner.channel(transport),
  });
  const abi = new ProcessABI({
    processIdentity: service.processIdentity,
    memory: () => guest.memory,
    descriptors: wasi.descriptors,
    fs,
    pid: service.pid,
    service,
    signals: service.signals,
    createPipe: () => pipes.createPipe(),
  });
  const module = pipeFilestatModule();
  Object.assign(processImports, abi.imports);
  const imports = wasi.imports(module);
  const instance = new WebAssembly.Instance(module, imports);
  const guest = instance.exports as unknown as PipeFilestatGuest;
  let worker: Worker | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let connection: ReturnType<typeof createFilesystemConnection> | undefined;
  try {
    connection = createFilesystemConnection();
    wasi.start(instance);
    assertDescriptorKinds(wasi.descriptors, guest.fd_kind);
    assertStdioKinds(wasi.descriptors, guest.fd_kind);
    if (guest.pipe(32) !== 0) throw new Error("guest pipe creation failed");
    const view = new DataView(guest.memory.buffer),
      reader = view.getUint32(32, true),
      writer = view.getUint32(36, true);
    assertPipeStdio(wasi.descriptors, guest.fd_kind, reader, writer);
    assertPipeFilestat(guest, reader, pipeReadRights);
    assertPipeFilestat(guest, writer, pipeWriteRights);
    // A page-thread guest cannot block on the owner, so the page spawns for it.
    const pid = await publishHostSpawn(service, service.pid, {
      executable: "pipe-filestat",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [
        { parent: reader, child: 17 },
        { parent: writer, child: 18 },
      ],
    });
    child = await owner.launched(pid);
    // Stdio assertions installed aliases too; release every parent endpoint binding.
    for (const fd of [reader, writer, 0, 1, 2]) {
      wasi.descriptors.close(fd);
      if (guest.fd_kind(fd) !== -8) throw new Error(`parent pipe fd ${fd} remained open`);
    }
    worker = new Worker(workerUrl, { type: "module" });
    const done = Promise.withResolvers<void>();
    timer = setTimeout(
      () => done.reject(new Error("inherited pipe filestat worker timeout")),
      10_000,
    );
    worker.onerror = (event) => done.reject(event.error ?? new Error(event.message));
    worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => childMessage(data, done);
    worker.postMessage(
      {
        controlGrant: { kind: "unbounded" },
        module,
        args: [],
        env: {},
        filesystem: connection.client,
        runtimeProcess: standaloneRuntimeProcess(child),
      },
      [connection.client.port],
    );
    await done.promise;
  } finally {
    clearTimeout(timer);
    worker?.terminate();
    wasi.descriptors.dispose();
    for (const token of child?.resources ?? []) codec.discard(token);
    owner.dispose();
    connection?.client.port.close();
    connection?.server.port.close();
  }
}

/** Even a worker with no process transport must instantiate the fd_kind import. */
export async function browserFdKindWithoutProcess(): Promise<void> {
  const connection = createFilesystemConnection();
  let ran = false;
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: fdKindModule(),
        args: [],
        env: {},
        filesystem: connection.client,
      },
      {
        setup({ fs }) {
          detachKernelDescriptors(fs);
          fs.preopen = () => 1;
          fs.retain = (handle) => handle;
          fs.release = () => {};
        },
        run({ instance, wasi }) {
          const kind = instance.exports.fd_kind as (fd: number) => number;
          assertDescriptorKinds(wasi.descriptors, kind);
          assertStdioKinds(wasi.descriptors, kind);
          ran = true;
          return 0;
        },
      },
      {
        crossOriginIsolated: true,
        postMessage(message) {
          if (message.type === "error") throw new Error(message.message);
        },
      },
    );
    if (!ran) throw new Error("signal-only worker did not run fd_kind guest");
  } finally {
    connection.client.port.close();
    connection.server.port.close();
  }
}
