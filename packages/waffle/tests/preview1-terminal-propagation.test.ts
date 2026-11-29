import { expect, test } from "bun:test";
import {
  attachTerminal,
  claimTerminalAuthority,
  createRuntimeTerminalCodec,
  createTerminalInput,
  createTerminalInputPolicy,
  createTerminalSession,
  type TerminalResult,
} from "../browser/runtime-terminals.js";
import { DescriptorTable } from "../core/descriptors.js";
import { createRuntime } from "../index.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { installPrograms } from "../programs/index.js";
import { leb, section, text } from "./fixtures/publication-wasm.js";

function preview1Program(
  imports: number[],
  types: number[],
  start: number[],
  data: number[],
  locals = [0],
): Uint8Array {
  const body = locals.concat(start, 0x0b);
  return Uint8Array.from(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, types),
      section(2, imports),
      section(3, [1, 0]),
      section(5, [1, 0, 1]),
      section(7, [2].concat(text("memory"), [2, 0], text("_start"), [0, imports[0]!])),
      section(10, [1].concat(leb(body.length), body)),
      section(11, [1, 0, 0x41, 0, 0x0b].concat(leb(data.length), data)),
    ),
  );
}

function parentProgram(): Uint8Array {
  const request = Array.from(
    new TextEncoder().encode(
      JSON.stringify({
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ parent: 0, child: 0 }],
      }),
    ),
  );
  if (request.length >= 128) throw new Error("Expected a one-byte spawn request length");
  // Spawn a child with inherited fd 0 and wait until the broker confirms its exit.
  return preview1Program(
    [2].concat(
      text("runtime_proc"),
      text("spawn"),
      [0, 1],
      text("runtime_proc"),
      text("wait"),
      [0, 1],
    ),
    [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f],
    [
      0x41,
      0,
      0x41,
      request.length | 0x80,
      0,
      0x10,
      0, // spawn(0, request.length)
      0x21,
      0, // save pid
      0x03,
      0x40,
      0x20,
      0,
      0x41,
      0,
      0x10,
      1, // wait(pid, 0)
      0x41,
      0x7a,
      0x46,
      0x0d,
      0, // retry while status == -6 (AGAIN)
      0x0b,
    ],
    request,
    [1, 1, 0x7f],
  );
}

function childProgram(): Uint8Array {
  return preview1Program(
    [2].concat(
      text("wasi_snapshot_preview1"),
      text("fd_read"),
      [0, 1],
      text("wasi_snapshot_preview1"),
      text("proc_exit"),
      [0, 2],
    ),
    [3, 0x60, 0, 0, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0],
    [
      0x41,
      0,
      0x41,
      0,
      0x41,
      1,
      0x41,
      8,
      0x10,
      0,
      0x1a, // read via iovec at 0
      0x41,
      16,
      0x2d,
      0,
      0,
      0x41,
      0xc1,
      0,
      0x47,
      0x10,
      1, // exit if byte != 'A'
    ],
    [16, 0, 0, 0, 1, 0, 0, 0],
  );
}

function required<T>(result: TerminalResult<T>): T {
  if (result.kind === "error") throw new Error(result.code);
  return result.value;
}

for (const observeOperations of [false, true])
  test(`default Preview 1 worker preserves terminal input through a spawn (observe ${observeOperations})`, async () => {
    const runtime = createRuntime({ observeOperations });
    const descriptors = new DescriptorTable();
    const root = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
    });
    root.data = { filesystem: runtime.filesystem.createIdentity() };
    const input = createTerminalInput();
    const display = createTerminalSession({
      controller: root,
      geometry: { columns: 80, rows: 24 },
    });
    const policy = createTerminalInputPolicy({ input });
    const authority = required(
      claimTerminalAuthority({
        identity: display.identity,
        process: root,
        checkActive() {},
        policy,
      }),
    );
    const group = required(authority.createGroup({ initialMode: "raw" }));
    try {
      await installPrograms(runtime, [
        {
          name: "terminal-propagation",
          programs: [
            { path: "/bin/parent", source: async () => parentProgram() },
            { path: "/bin/child", source: async () => childProgram() },
          ],
        },
      ]);
      const service = await runtime.processes();
      await service.adoptRuntimeRoot(root, {
        memory: [],
        prepareDescendant: {
          terminal: authority,
          run(descendant) {
            required(authority.admitExisting({ group, pid: descendant.pid }));
            return { kind: "ok", value: undefined };
          },
        },
      });
      required(authority.admitExisting({ group, pid: root.pid }));
      required(authority.acquire({ group, expected: null }));
      const attachment = attachTerminal({
        context: display.inherit(),
        process: root,
        checkActive() {},
        policy,
      });
      descriptors.openAt(0, attachment.resolve(0), (1n << 29n) - 1n, 0n);
      expect(input.push(Uint8Array.of(65))).toBe(1);
      const messages: WorkerProcessMessage[] = [];
      const client = new WorkerProcessClient({
        transport: root,
        descriptors,
        codec: createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() }),
        prepareSpawn: () => ({
          data: {
            filesystem: runtime.filesystem.createIdentity(),
            terminalContext: display.inherit(),
            terminalInput: input.buffer,
          },
        }),
        postMessage: (message) => messages.push(message),
      });
      const pid = client.spawn(root.pid, {
        executable: "/bin/parent",
        argv: ["parent"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ parent: 0, child: 0 }],
      });
      const supervisor = await service.ready();
      const childExit = Promise.withResolvers<unknown>();
      supervisor.onChildExit((event) => {
        if (event.parentPid === pid) childExit.resolve(event.result);
      });
      for (const message of messages) await service.runtimeMessage(message, root.pid);
      await supervisor.start(pid);
      expect(await childExit.promise).toMatchObject({ kind: "exited", code: 0 });
      expect(runtime.operationDiagnostics().status).toBe(
        observeOperations ? "recording" : "disabled",
      );
    } finally {
      await runtime.dispose();
      descriptors.dispose();
      display.close("disposed");
    }
  }, 15_000);
