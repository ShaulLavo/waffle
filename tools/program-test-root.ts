import type { Runtime } from "@waffle-os/runtime";
import {
  createSharedControlAllocator,
  createWorkerProcessTransport,
  WorkerPipeHost,
  type SpawnRequest,
  publishHostSpawn,
} from "@waffle-os/runtime/adapter/host";
import {
  DescriptorTable,
  createRuntimeTerminalCodec,
  workerProcessPipeRegistry,
  WorkerProcessClient,
  ownerAttachmentPort,
  type WorkerProcessMessage,
  SignalClaim,
} from "@waffle-os/runtime/adapter/worker";

export type TestExecution = { status: number; stdout: string; stderr: string };
export type TestRequest = Pick<SpawnRequest, "executable" | "argv" | "env" | "cwd"> & {
  readonly input?: string;
};

function decode(chunks: readonly Uint8Array[]) {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

function inputPipe(pipes: WorkerPipeHost, descriptors: DescriptorTable, input: string): number {
  const [reader, writer] = pipes.createPipe();
  const bytes = new TextEncoder().encode(input);
  try {
    if (writer.write([bytes]) !== bytes.length) throw new Error("Short test stdin write");
    return descriptors.open(reader, (1n << 1n) | (1n << 21n) | (1n << 27n), 0n);
  } catch (error) {
    reader.close();
    throw error;
  } finally {
    writer.close();
  }
}

async function drainPipe(
  reader: ReturnType<WorkerPipeHost["createPipe"]>[0],
  output: Uint8Array[],
  stop: () => Promise<boolean>,
): Promise<void> {
  const buffer = new Uint8Array(4096);
  try {
    for (;;) {
      const count = reader.tryRead!([buffer]);
      if (count === 0) return;
      if (count < 0) await new Promise((resolve) => setTimeout(resolve, 1));
      if (count < 0) continue;
      output.push(buffer.slice(0, count));
      if (await stop()) return;
    }
  } finally {
    reader.close();
  }
}

/** Test-only page/root controller; all process, descriptor and worker behavior is Waffle's. */
export async function createProgramTestRoot(runtime: Runtime) {
  const service = await runtime.processes();
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  transport.data = { filesystem: runtime.filesystem.createIdentity() };
  const output = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[] };
  await service.adoptRuntimeRoot(transport, {
    memory: [],
    output: (fd, data) => (fd === 2 ? output.stderr : output.stdout).push(data.slice()),
  });
  const supervisor = await service.ready();
  const descriptors = new DescriptorTable();
  for (const fd of [0, 1, 2]) {
    descriptors.openAt(
      fd,
      {
        kind: "terminal",
        read: () => 0,
        write: (chunks) => chunks.reduce((sum, chunk) => sum + chunk.length, 0),
        readiness: () => ({ readable: true, writable: true, hangup: fd === 0 }),
      },
      (fd === 0 ? 1n << 1n : 1n << 6n) | (1n << 21n) | (1n << 27n),
      0n,
    );
  }
  const notices: WorkerProcessMessage[] = [];
  const pipes = new WorkerPipeHost({
    allocateShared: createSharedControlAllocator(
      service.rootControlGrant(transport.pid),
      (buffer) => service.rootControlAllocated(transport.pid, buffer),
    ),
    transport,
    registry: workerProcessPipeRegistry(transport),
    // The root's pipes reach the owner on its image's attachment port, as a guest's would.
    notice: (handle) => ownerAttachmentPort(service.processOwner(transport.pid)).postPipe(handle),
  });
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec: createRuntimeTerminalCodec({ descriptors, fallback: pipes.codec() }),
    processOwner: service.processOwner(transport.pid),
    // The root is the process's only image, so it claims its catchable signals.
    signalClaim: SignalClaim.MAIN,
    postMessage: (message) => notices.push(message),
  });
  const active = new Set<number>();
  const flush = async () => {
    while (notices.length) await service.runtimeMessage(notices.shift()!, transport.pid);
  };
  const spawn = async (request: TestRequest, stdoutFd = 1) => {
    const input =
      request.input === undefined ? undefined : inputPipe(pipes, descriptors, request.input);
    try {
      const child = await publishHostSpawn(client, transport.pid, {
        executable: request.executable,
        argv: request.argv,
        env: request.env,
        cwd: request.cwd,
        job: -1,
        fds: [
          { child: 0, parent: input ?? 0 },
          { child: 1, parent: stdoutFd },
          { child: 2, parent: 2 },
        ],
      });
      return child;
    } finally {
      if (input !== undefined) descriptors.close(input);
    }
  };
  async function execute(
    request: TestRequest,
    stdoutFd = 1,
    drained?: Promise<void>,
    started?: (pid: number) => void,
  ): Promise<TestExecution> {
    output.stdout.length = 0;
    output.stderr.length = 0;
    const child = await spawn(request, stdoutFd);
    started?.(child);
    active.add(child);
    await flush();
    await service.admitted(child);
    // A child the page refused at receipt never reaches the supervisor: its start failure is
    // only in the process directory, which the wait below reads.
    const supervised = supervisor.get(child)
      ? await supervisor.waitForExit(transport.pid, child)
      : undefined;
    const deadline = performance.now() + 5000;
    while (!client.childExited(transport.pid, child)) {
      if (performance.now() > deadline) throw new Error(`Child ${child} did not physically retire`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const reaped = client.wait(transport.pid, child);
    const exit = supervised ?? reaped!;
    await flush();
    active.delete(child);
    await drained;
    return {
      status: exit.kind === "start-failed" ? 127 : (exit.status ?? 128),
      stdout: decode(output.stdout),
      stderr:
        (exit.kind === "start-failed" ? `start-failed ${exit.error}\n` : "") +
        decode(output.stderr),
    };
  }
  return {
    exec: (request: TestRequest) => execute(request),
    async execPipe(
      request: TestRequest,
      stop?: { readonly kind: "head" } | { readonly kind: "signal"; readonly signal: number },
    ): Promise<TestExecution> {
      const [reader, writer] = pipes.createPipe();
      const fd = descriptors.open(writer, 127n, 63n);
      let child = 0;
      const drain = drainPipe(reader, output.stdout, async () => {
        if (stop?.kind === "signal") await service.kill(child, stop.signal);
        return stop !== undefined;
      });
      try {
        const result = execute(request, fd, drain, (pid) => {
          child = pid;
        });
        descriptors.close(fd);
        return await result;
      } finally {
        reader.close();
      }
    },
    async dispose() {
      const stopped = await Promise.allSettled(
        Array.from(active, (child) => service.kill(child, 9)),
      );
      descriptors.dispose();
      if (descriptors.inheritable().length) throw new Error("Test root retained descriptors");
      const failed = stopped.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    },
  };
}
