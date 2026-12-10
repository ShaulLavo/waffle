import type { Runtime } from "../runtime.js";
import type { RuntimeRootOptions } from "../browser/process-broker.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { createWorkerPipeCodec, WorkerPipeHost } from "../proc/worker-pipes.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

export async function commandShell(
  runtime: Runtime,
  cleanup: Array<() => void | Promise<void>>,
  options: Omit<RuntimeRootOptions, "memory"> = {},
) {
  const service = await runtime.processes();
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  const identity = runtime.filesystem.createIdentity();
  transport.data = { filesystem: identity };
  await service.adoptRuntimeRoot(transport, { memory: [], ...options });
  const filesystem = new VfsRuntimeClient(runtime.filesystem.connect(identity));
  cleanup.push(() => filesystem.dispose());
  const descriptors = new DescriptorTable();
  cleanup.push(() => descriptors.dispose());
  const notices: WorkerProcessMessage[] = [];
  const codec = createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() });
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    codec,
    processOwner: service.processOwner(transport.pid),
    // Redirected files are the root's own kernel fds; the owner clones them for the child.
    describeSpawn: () => ({
      codec: createRuntimeTerminalCodec({
        descriptors,
        fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(filesystem) }),
      }),
    }),
    postMessage: (message) => notices.push(message),
  });
  // The root's guest pipes: each notice registers its pipe with the owner before a spawn names it.
  const pipes = new WorkerPipeHost({
    transport,
    registry: workerProcessPipeRegistry(transport),
    pipe: { capacity: 4096 },
    notice: (handle) => ownerAttachmentPort(service.processOwner(transport.pid)).postPipe(handle),
  });
  const supervisor = await service.ready();
  const flush = async () => {
    while (notices.length) await service.runtimeMessage(notices.shift()!, transport.pid);
  };
  return {
    service,
    supervisor,
    root: transport.pid,
    descriptors,
    filesystem,
    client,
    transport,
    /** A pipe of the root, as its guest creates one: `[reader, writer]`. */
    createPipe: () => pipes.createPipe(),
    async spawn(
      executable: string,
      argv = [executable],
      fds: { parent: number; child: number }[] = [],
    ) {
      const pid = await publishHostSpawn(client, transport.pid, {
        executable,
        argv,
        env: {},
        cwd: "/",
        job: -1,
        fds,
      });
      await flush();
      await service.admitted(pid);
      const exit = supervisor.waitForExit(transport.pid, pid);
      // Join the launch the page admission started, so callers see the child's context.
      await supervisor.start(pid);
      return {
        pid,
        exit,
        collect: async () => {
          const result = await supervisor.waitForExit(transport.pid, pid);
          client.wait(transport.pid, pid);
          await flush();
          return result;
        },
      };
    },
    async file(fd: number, path: string, append = false) {
      await runtime.filesystem.writeFile(path, new Uint8Array());
      const resolved = filesystem.resolve(filesystem.preopen("/"), path.slice(1), true);
      if (typeof resolved === "number" || resolved.node === undefined)
        throw new Error("missing file");
      const handle = resolved.node;
      filesystem.retain(handle);
      descriptors.openAt(fd, { kind: "file", handle, append }, 2n | 64n, 0n, () =>
        filesystem.release(handle),
      );
    },
  };
}
