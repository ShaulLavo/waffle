import { afterEach, describe, expect, test } from "bun:test";
import wabt from "wabt";
import { createRuntime, type GuestLauncher, type Runtime } from "../index.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FilesystemClient } from "../fs/client.js";
import { createFilesystemIdentity, FilesystemError } from "../fs/protocol.js";
import { MAX_FRAME_BYTES } from "../fs/multitab-protocol.js";
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js";
import { declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js";
import {
  DEFAULT_EXECUTABLE_LIMITS,
  EXECUTABLE_CHUNK_BYTES,
  MAX_REVISION_RETRIES,
  MAX_SHEBANG_HEADER_BYTES,
} from "../proc/executable-admission.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import {
  ExecutableRegistry,
  type ExecutableFileAdmission,
  type ExecutableMetadata,
} from "../proc/registry.js";
import { startCommand } from "../proc/start-command.js";
import { ProcessTable } from "../proc/table.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { createWorkerPipeCodec } from "../proc/worker-pipes.js";
import { preview1Launcher } from "../programs/collection.js";
import { processFilesystem } from "./fixtures/process-filesystem.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { openColdVfsFixture, type ColdVfsFixture } from "./fixtures/vfs-backends.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let runtime: Runtime | undefined;
const tables: DescriptorTable[] = [];
const coldFixtures: ColdVfsFixture[] = [];
const extraCleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of extraCleanups.splice(0).reverse()) await cleanup();
  await runtime?.dispose();
  runtime = undefined;
  for (const table of tables.splice(0)) table.dispose();
  for (const fixture of coldFixtures.splice(0)) await fixture.close();
});

async function rejects(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => {
      throw new Error("expected rejection");
    },
    (error: unknown) => error,
  );
}

function createTestRuntime(launcher?: GuestLauncher) {
  const owner = createRuntime({
    programs: launcher ? { launcher } : undefined,
    filesystem: { mode: "memory", workerURL: new URL("../browser/fs-worker.ts", import.meta.url) },
  });
  runtime = owner;
  return owner;
}

function escapeWatBytes(value: string): string {
  return Array.from(
    encoder.encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function compileWat(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt();
  const parsed = compiler.parseWat("fixture.wat", wat);
  try {
    const raw = parsed.toBinary({}).buffer;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return copy;
  } finally {
    parsed.destroy();
  }
}

async function makeWriterWasm(text: string, exitCode = 0): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = encoder.encode(text);
  const wat = `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${escapeWatBytes(text)}")
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 64))
      (i32.store (i32.const 4) (i32.const ${bytes.byteLength}))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (call $exit (i32.const ${exitCode}))))`;
  return compileWat(wat);
}

async function makePidWriterWasm(prefix: string): Promise<Uint8Array<ArrayBuffer>> {
  const prefixBytes = encoder.encode(prefix);
  const wat = `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "getpid" (func $getpid (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${escapeWatBytes(prefix)}")
    (func (export "_start")
      (local $pid i32)
      (local $pos i32)
      (local.set $pid (call $getpid))
      (local.set $pos (i32.const 200))
      (loop $digits
        (local.set $pos (i32.sub (local.get $pos) (i32.const 1)))
        (i32.store8 (local.get $pos) (i32.add (i32.const 48) (i32.rem_u (local.get $pid) (i32.const 10))))
        (local.set $pid (i32.div_u (local.get $pid) (i32.const 10)))
        (br_if $digits (local.get $pid)))
      (i32.store (i32.const 0) (i32.const 64))
      (i32.store (i32.const 4) (i32.const ${prefixBytes.byteLength}))
      (i32.store (i32.const 8) (local.get $pos))
      (i32.store (i32.const 12) (i32.sub (i32.const 200) (local.get $pos)))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 2) (i32.const 16)))))`;
  return compileWat(wat);
}

async function makeSpinWasm(): Promise<Uint8Array<ArrayBuffer>> {
  const wat = `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 32) "spin")
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 32))
      (i32.store (i32.const 4) (i32.const 4))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (loop $forever (br $forever))))`;
  return compileWat(wat);
}

async function makeExecCallerWasm(
  executable: string,
  argv: readonly string[],
  expectFailure = false,
): Promise<Uint8Array<ArrayBuffer>> {
  const json = JSON.stringify({
    executable,
    argv,
    env: {},
    cwd: "/",
    fds: [
      { parent: 1, child: 1 },
      { parent: 2, child: 2 },
      { parent: 3, child: 3 },
    ],
  });
  const body = expectFailure
    ? `(local $res i32)
       (local.set $res (call $exec (i32.const 32) (i32.const ${json.length})))
       (call $exit (i32.sub (i32.const 0) (local.get $res)))`
    : `(drop (call $exec (i32.const 32) (i32.const ${json.length})))
       unreachable`;
  const wat = `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 32) "${escapeWatBytes(json)}")
    (func (export "_start") ${body}))`;
  return compileWat(wat);
}

async function makeSpawnChildWasm(executable: string): Promise<Uint8Array<ArrayBuffer>> {
  const json = JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    job: -1,
    fds: [{ parent: 1, child: 1 }],
  });
  const wat = `(module
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "wait" (func $wait (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${escapeWatBytes(json)}")
    (func (export "_start")
      (local $pid i32)
      (local.set $pid (call $spawn (i32.const 64) (i32.const ${json.length})))
      (if (i32.le_s (local.get $pid) (i32.const 0))
        (then (call $exit (i32.const 99))))
      (loop $poll
        (br_if $poll (i32.lt_s (call $wait (local.get $pid) (i32.const 0)) (i32.const 0))))
      (if (i32.ne (i32.load (i32.const 0)) (i32.const 0))
        (then (call $exit (i32.const 98))))
      (call $exit (i32.load (i32.const 4)))))`;
  return compileWat(wat);
}

async function makeOpenSelfReadWasm(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const rel = path.replace(/^\/+/, "");
  const wat = `(module
    (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${escapeWatBytes(rel)}")
    (func (export "_start")
      (call $exit (call $open
        (i32.const 3) (i32.const 0) (i32.const 64) (i32.const ${rel.length})
        (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 8)))))`;
  return compileWat(wat);
}

/** Appends a valid WebAssembly custom section so the binary exceeds multiple 64 KiB chunks. */
function padWasmWithCustomSection(
  source: Uint8Array<ArrayBuffer>,
  minTotalBytes: number,
): Uint8Array<ArrayBuffer> {
  if (source.byteLength >= minTotalBytes) return source;
  const sectionName = encoder.encode("pad");
  const payloadLength = Math.max(16, minTotalBytes - source.byteLength);
  const nameLenLeb = encodeUleb(sectionName.byteLength);
  const bodyLength = nameLenLeb.length + sectionName.byteLength + payloadLength;
  const bodyLenLeb = encodeUleb(bodyLength);
  const total = source.byteLength + 1 + bodyLenLeb.length + bodyLength;
  const output = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  output.set(source, offset);
  offset += source.byteLength;
  output[offset++] = 0; // custom section id
  output.set(bodyLenLeb, offset);
  offset += bodyLenLeb.length;
  output.set(nameLenLeb, offset);
  offset += nameLenLeb.length;
  output.set(sectionName, offset);
  offset += sectionName.byteLength;
  for (let i = 0; i < payloadLength; i++) output[offset + i] = (i * 31 + 7) & 0xff;
  return output;
}

function encodeUleb(value: number): number[] {
  const bytes: number[] = [];
  do {
    const byte = value & 0x7f;
    value >>>= 7;
    bytes.push(value ? byte | 0x80 : byte);
  } while (value);
  return bytes;
}

async function setModeOnRuntime(owner: Runtime, path: string, mode: number): Promise<void> {
  await owner.filesystem.resolvePath("/");
  const client = new FilesystemClient(owner.filesystem.fork());
  try {
    await setModeOnClient(client, path, mode);
  } finally {
    client.dispose();
  }
}

async function setModeOnClient(
  client: FilesystemClient,
  path: string,
  mode: number,
): Promise<void> {
  const root = (await client.asyncCall("preopen", ["/"])) as number;
  const rel = path.replace(/^\/+/, "");
  const resolved = (await client.asyncCall("resolve", [root, rel, false])) as
    | { node?: number }
    | number;
  if (typeof resolved === "number" || resolved.node === undefined)
    throw new Error(`setMode resolve failed for ${path}`);
  const errno = (await client.asyncCall("setMode", [resolved.node, mode])) as number;
  if (errno) throw new FilesystemError(errno, `setMode(${path}, ${mode.toString(8)}) failed`);
}

async function createSymlinkOnRuntime(owner: Runtime, path: string, target: string): Promise<void> {
  await owner.filesystem.resolvePath("/");
  const client = new FilesystemClient(owner.filesystem.fork());
  try {
    const slash = path.lastIndexOf("/");
    const parent = path.slice(0, slash) || "/";
    await client.asyncCall("mkdirp", [parent]);
    const dir = (await client.asyncCall("preopen", [parent])) as number;
    const resolved = await client.asyncCall("resolve", [dir, path.slice(slash + 1), false]);
    const errno = (await client.asyncCall("symlink", [resolved, target])) as number;
    if (errno) throw new FilesystemError(errno, `symlink(${path} -> ${target}) failed`);
  } finally {
    client.dispose();
  }
}

async function writeExecutable(
  owner: Runtime,
  path: string,
  bytes: Uint8Array | string,
  mode = 0o755,
): Promise<void> {
  await owner.filesystem.writeFile(path, bytes);
  await setModeOnRuntime(owner, path, mode);
}

async function writeExecutableOnClient(
  client: FilesystemClient,
  path: string,
  bytes: Uint8Array,
  mode = 0o755,
): Promise<void> {
  const slash = path.lastIndexOf("/");
  if (slash > 0) await client.asyncCall("mkdirp", [path.slice(0, slash)]);
  await client.asyncCall("writeFile", [path], bytes);
  await setModeOnClient(client, path, mode);
}

async function createColdHarness(fixture: ColdVfsFixture) {
  const ports: MessagePort[] = [];
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const procFs = processFilesystem(fixture.service, reservations, ports);
  const brokerRef: { current?: BrowserProcessBroker } = {};
  const fileAdmission: ExecutableFileAdmission = {
    resolve: async (path) =>
      (await fixture.client.asyncCall("resolveExecutable", [path])) as
        | ExecutableMetadata
        | undefined,
    readChunk: async (path, id, version, offset, length) =>
      (await fixture.client.asyncCall("readExecutableChunk", [
        path,
        id,
        version,
        offset,
        length,
      ])) as Uint8Array | undefined,
    compileWasm: async (source) => compileInterruptibleOwned(source, "ordinary"),
    defaultExecution: {
      kind: "guest",
      launch: (context) =>
        brokerRef.current!.launchWorker(context, {
          workerUrl: new URL("../browser/preview1-worker.ts", import.meta.url).href,
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        }),
    },
    defaultAdapter: "preview1",
  };
  const registry = new ExecutableRegistry(
    async (path) =>
      (await fixture.client.asyncCall("resolvePath", [path])) as
        | { path: string; kind: "file" | "dir" | "socket" }
        | undefined,
    async (path) => (await fixture.client.asyncCall("readFile", [path])) as Uint8Array | undefined,
    fileAdmission,
  );
  const identities = new ProcessIdentityAllocator();
  const broker = new BrowserProcessBroker({
    registry,
    table: new ProcessTable(),
    filesystem: procFs,
    identities,
    reservations,
    launch: (context) => context.execution!.launch(context),
  });
  brokerRef.current = broker;
  const transport = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  const rootIdentity = createFilesystemIdentity(fixture.client.connection);
  transport.data = { filesystem: rootIdentity };
  const output: string[] = [];
  await broker.adoptRuntimeRoot(transport, {
    memory: [],
    output: (_fd, bytes) => output.push(decoder.decode(bytes)),
  });
  const notices: WorkerProcessMessage[] = [];
  const descriptors = new DescriptorTable();
  tables.push(descriptors);
  const write = (chunks: readonly Uint8Array[]) => {
    for (const chunk of chunks) output.push(decoder.decode(chunk));
    return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  };
  descriptors.openAt(
    1,
    {
      kind: "terminal",
      read: () => 0,
      write,
      tryWrite: write,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    },
    64n,
    0n,
  );
  descriptors.inherit(2, descriptors.get(1)!);
  const codec = createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() });
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    prepareSpawn: () => ({
      data: { filesystem: createFilesystemIdentity(fixture.client.connection) },
    }),
    postMessage: (message) => notices.push(message),
  });
  const supervisor = await broker.ready();
  const rootPid = transport.pid;
  extraCleanups.push(async () => {
    await broker.dispose();
    reservations.dispose();
    for (const port of ports) port.close();
  });
  return {
    registry,
    async run(executable: string, argv: string[] = [executable]) {
      output.length = 0;
      const child = client.spawn(rootPid, {
        executable,
        argv,
        env: {},
        cwd: "/",
        job: -1,
        fds: [
          { parent: 1, child: 1 },
          { parent: 2, child: 2 },
        ],
      });
      while (notices.length) await broker.runtimeMessage(notices.shift()!, rootPid);
      await supervisor.start(child);
      const exit = await supervisor.waitForExit(rootPid, child);
      client.wait(rootPid, child);
      while (notices.length) await broker.runtimeMessage(notices.shift()!, rootPid);
      return { exit, output: output.join("") };
    },
  };
}

function createGatedLauncher(
  launched: { executable: string; argv: readonly string[] }[],
  onEnter: () => Promise<void> | undefined,
): GuestLauncher {
  return (context, service) => {
    launched.push({ executable: context.request.executable, argv: context.request.argv.slice() });
    let handle: { terminate(): void } | undefined;
    let stopped = false;
    const launch = async () => {
      const wait = onEnter();
      if (wait) await wait;
      const running = await preview1Launcher(context, service);
      if (stopped) running.terminate();
      else handle = running;
    };
    void launch();
    return {
      terminate() {
        stopped = true;
        handle?.terminate();
      },
    };
  };
}

describe("K1 ordinary filesystem image admission", () => {
  test("executes installed-from-bytes Wasm, supports copy/rename/replacement/chmod, and interrupts CPU loops", async () => {
    const owner = createTestRuntime();
    const helloV1 = await makeWriterWasm("v1-hello\n", 0);
    const helloV2 = await makeWriterWasm("v2-replaced\n", 7);
    const spinner = await makeSpinWasm();

    await writeExecutable(owner, "/bin/hello", helloV1, 0o755);
    const shell = await createProgramShell(owner, tables);

    // Installed-from-bytes runs through default preview1 worker with no registerProgram call.
    expect(await shell.access("/bin/hello")).toBe(0);
    expect(await shell.exec("/bin/hello", ["/bin/hello"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("v1-hello\n");

    // Copy to a new path executes cleanly.
    const copied = await owner.filesystem.readFile("/bin/hello");
    await writeExecutable(owner, "/bin/hello-copy", copied!, 0o755);
    shell.output.length = 0;
    expect(await shell.exec("/bin/hello-copy", ["/bin/hello-copy"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("v1-hello\n");

    // Rename moves the executable; old path returns ENOENT, new path runs.
    await owner.filesystem.move("/bin/hello", "/bin/hello-moved");
    expect(await shell.access("/bin/hello")).toBe(-44);
    expect(await shell.exec("/bin/hello", ["/bin/hello"])).toMatchObject({
      kind: "start-failed",
      error: "ENOENT",
    });
    shell.output.length = 0;
    expect(await shell.exec("/bin/hello-moved", ["/bin/hello-moved"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("v1-hello\n");

    // In-place replacement runs the new image bytes.
    await writeExecutable(owner, "/bin/hello-moved", helloV2, 0o755);
    shell.output.length = 0;
    expect(await shell.exec("/bin/hello-moved", ["/bin/hello-moved"])).toMatchObject({
      kind: "exited",
      code: 7,
    });
    expect(shell.output.join("")).toBe("v2-replaced\n");

    // Removing execute permission immediately denies subsequent X_OK and spawn.
    await setModeOnRuntime(owner, "/bin/hello-moved", 0o600);
    expect(await shell.access("/bin/hello-moved")).toBe(-2);
    expect(await shell.exec("/bin/hello-moved", ["/bin/hello-moved"])).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    });

    // Unregistered Wasm passes through interruption rewriter so CPU-bound loops stop on SIGKILL.
    await writeExecutable(owner, "/bin/spin", spinner, 0o755);
    shell.output.length = 0;
    const running = await shell.spawn("/bin/spin", ["/bin/spin"]);
    const deadline = performance.now() + 10_000;
    while (!shell.output.join("").includes("spin")) {
      if (performance.now() > deadline) throw new Error("spinner did not start");
      await Bun.sleep(5);
    }
    running.kill();
    expect(await running.exit).toMatchObject({ kind: "signaled", code: 9, status: 137 });
  });

  test("enforces execute permission including execute-only 0100 and metadata-only X_OK", async () => {
    const owner = createTestRuntime();
    const hello = await makeWriterWasm("exec-only-ok\n", 0);
    const openSelf = await makeOpenSelfReadWasm("/bin/exec-only-open");

    // 0600 file fails X_OK and spawn with EACCES.
    await owner.filesystem.writeFile("/bin/no-exec", hello);
    // 0100 execute-only file runs, while direct readFile and WASI path_open(O_RDONLY) fail EACCES.
    await writeExecutable(owner, "/bin/exec-only", hello, 0o100);
    await writeExecutable(owner, "/bin/exec-only-open", openSelf, 0o100);
    // 0755 non-Wasm and corrupt Wasm pass metadata-only X_OK (0) and fail spawn with ENOEXEC.
    await writeExecutable(owner, "/bin/not-wasm", "plain text\n", 0o755);
    await writeExecutable(
      owner,
      "/bin/corrupt-wasm",
      new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]),
      0o755,
    );
    await writeExecutable(owner, "/bin/bad-shebang", "#!   \nbody\n", 0o755);
    await owner.filesystem.mkdirp("/dir/sub");
    await writeExecutable(owner, "/dir/sub/tool", hello, 0o755);
    await createSymlinkOnRuntime(owner, "/bin/dangling", "/bin/does-not-exist");
    await createSymlinkOnRuntime(owner, "/bin/loop-a", "/bin/loop-b");
    await createSymlinkOnRuntime(owner, "/bin/loop-b", "/bin/loop-a");

    const shell = await createProgramShell(owner, tables);

    expect(await shell.access("/bin/no-exec")).toBe(-2);
    expect(await shell.exec("/bin/no-exec", ["/bin/no-exec"])).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    });

    // Execute-only 0100: host readFile fails EACCES, WASI open(O_RDONLY) fails EACCES (errno 2),
    // yet X_OK and execution succeed.
    expect(await rejects(owner.filesystem.readFile("/bin/exec-only"))).toMatchObject({ errno: 2 });
    expect(await shell.access("/bin/exec-only")).toBe(0);
    expect(await shell.exec("/bin/exec-only", ["/bin/exec-only"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("exec-only-ok\n");
    expect(await shell.exec("/bin/exec-only-open", ["/bin/exec-only-open"])).toMatchObject({
      kind: "exited",
      code: 2, // WASI EACCES
    });

    // Metadata-only X_OK returns 0 for +x regular files regardless of payload; spawn returns ENOEXEC.
    for (const bad of ["/bin/not-wasm", "/bin/corrupt-wasm", "/bin/bad-shebang"]) {
      expect(await shell.access(bad)).toBe(0);
      expect(await shell.exec(bad, [bad])).toMatchObject({
        kind: "start-failed",
        error: "ENOEXEC",
      });
    }

    // Directory, trailing slash on file, dangling symlink, symlink loop, and blocked ancestor search.
    expect(await shell.access("/dir")).toBe(-2);
    expect(await shell.exec("/dir", ["/dir"])).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    });
    expect(await shell.access("/bin/exec-only/")).toBe(-54);
    expect(await shell.exec("/bin/exec-only/", ["/bin/exec-only/"])).toMatchObject({
      kind: "start-failed",
      error: "ENOTDIR",
    });
    expect(await shell.access("/bin/dangling")).toBe(-44);
    expect(await shell.access("/bin/loop-a")).toBe(-32);
    expect(await shell.exec("/bin/loop-a", ["/bin/loop-a"])).toMatchObject({
      kind: "start-failed",
      error: "ELOOP",
    });

    await setModeOnRuntime(owner, "/dir", 0o600);
    expect(await shell.access("/dir/sub/tool")).toBe(-2);
    expect(await shell.exec("/dir/sub/tool", ["/dir/sub/tool"])).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    });
  });

  test("binds shebang interpreter at admission while interpreter reads live script pathname", async () => {
    const launched: { executable: string; argv: readonly string[] }[] = [];
    let gatePause: Promise<void> | undefined;
    let enteredResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    const owner = createTestRuntime(
      createGatedLauncher(launched, () => {
        if (!gatePause) return undefined;
        enteredResolve?.();
        return gatePause;
      }),
    );

    const catBytes = wasiCat();
    const otherBytes = await makeWriterWasm("WRONG-INTERPRETER\n", 42);
    await writeExecutable(owner, "/bin/cat", catBytes, 0o755);
    await writeExecutable(owner, "/bin/other", otherBytes, 0o755);
    await writeExecutable(owner, "/scripts/live", "#!/bin/cat\noriginal-body\n", 0o755);
    await writeExecutable(owner, "/scripts/missing-interp", "#!/bin/no-such-interp\nbody\n", 0o755);
    await writeExecutable(owner, "/scripts/self", "#!/scripts/self\n", 0o755);
    await createSymlinkOnRuntime(owner, "/scripts/link", "/scripts/live");

    const shell = await createProgramShell(owner, tables);

    // Unregistered +x shebang pointing to unregistered +x Wasm interpreter.
    expect(await shell.exec("/scripts/live", ["live"])).toMatchObject({ kind: "exited", code: 0 });
    expect(shell.output.join("")).toBe("#!/bin/cat\noriginal-body\n");

    // Symlinked script preserves caller operand (/scripts/link) in interpreter argv.
    // (wasiCat opens with dirflags=0 so it exits 1 on a symlink, confirming it got /scripts/link.)
    launched.length = 0;
    expect(await shell.exec("/scripts/link", ["link"])).toMatchObject({ kind: "exited", code: 1 });
    expect(launched).toEqual([
      { executable: "/scripts/link", argv: ["/bin/cat", "/scripts/link"] },
    ]);

    // Missing interpreter: X_OK is metadata-only (0); execution fails ENOENT.
    expect(await shell.access("/scripts/missing-interp")).toBe(0);
    expect(await shell.exec("/scripts/missing-interp", ["missing"])).toMatchObject({
      kind: "start-failed",
      error: "ENOENT",
    });

    // Self-referencing shebang hits depth limit with ELOOP.
    expect(await shell.exec("/scripts/self", ["self"])).toMatchObject({
      kind: "start-failed",
      error: "ELOOP",
    });

    // Replace the script file between admission (resolve) and interpreter worker read:
    // the admitted interpreter (/bin/cat) stays bound and reads the updated pathname contents.
    shell.output.length = 0;
    launched.length = 0;
    let releaseGate!: () => void;
    gatePause = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pending = shell.exec("/scripts/live", ["live"]);
    await entered;
    await writeExecutable(owner, "/scripts/live", "#!/bin/other\nreplaced-body\n", 0o755);
    gatePause = undefined;
    releaseGate();
    expect(await pending).toMatchObject({ kind: "exited", code: 0 });
    expect(launched).toEqual([
      { executable: "/scripts/live", argv: ["/bin/cat", "/scripts/live"] },
    ]);
    expect(shell.output.join("")).toBe("#!/bin/other\nreplaced-body\n");
  });

  test("admits unregistered Wasm and shebangs through startCommand guest policies and guest spawn", async () => {
    const owner = createTestRuntime();
    const hello = await makeWriterWasm("guest-ok\n", 0);
    const spawner = await makeSpawnChildWasm("/bin/hello");

    await writeExecutable(owner, "/bin/hello", hello, 0o755);
    await writeExecutable(owner, "/bin/cat", wasiCat(), 0o755);
    await writeExecutable(owner, "/bin/spawner", spawner, 0o755);
    await writeExecutable(owner, "/scripts/greet", "#!/bin/cat\nhello-shebang\n", 0o755);

    // Explicit host command registration to verify byte-backed rejects shebangs targeting host commands.
    await owner.filesystem.writeFile("/bin/host-only", "marker\n");
    owner.registerHostAdapter("test:host", (context) => {
      context.started();
      context.exit(0);
      return { terminate() {} };
    });
    owner.registerProgram("/bin/host-only", {
      adapter: "test:host",
      module: new WebAssembly.Module(hello),
      cooperative: true,
    });
    await writeExecutable(owner, "/scripts/to-host", "#!/bin/host-only\n", 0o755);

    // Guest-only and byte-backed startCommand admit unregistered +x Wasm directly.
    for (const mode of ["byte-backed", "guest"] as const) {
      const result = await startCommand(owner, "/bin/hello", {
        filesystem: "runtime-root",
        programs: mode,
      }).result;
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 });
      expect(decoder.decode(result.stdout.bytes)).toBe("guest-ok\n");
    }

    // Restricted startCommand preserves refusal of all shebangs (even executable scripts
    // targeting ordinary VFS Wasm or host commands).
    for (const mode of ["byte-backed", "guest"] as const) {
      for (const script of ["/scripts/greet", "/scripts/to-host"]) {
        const result = await startCommand(owner, script, {
          filesystem: "runtime-root",
          programs: mode,
        }).result;
        expect(result.exit).toMatchObject({ kind: "start-failed", error: "EACCES" });
      }
    }

    // Guest spawning an unregistered +x Wasm child succeeds under guest-only admission.
    const parentResult = await startCommand(owner, "/bin/spawner", {
      filesystem: "runtime-root",
      programs: "guest",
    }).result;
    expect(parentResult.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(decoder.decode(parentResult.stdout.bytes)).toBe("guest-ok\n");
  });

  test("replaces process image with same-PID exec into unregistered Wasm and shebangs", async () => {
    const owner = createTestRuntime();
    const targetPid = await makePidWriterWasm("pid=");
    const execWasm = await makeExecCallerWasm("/bin/pid-target", ["/bin/pid-target"]);
    const execShebang = await makeExecCallerWasm("/scripts/cat-me", ["/scripts/cat-me"]);
    const execDenied = await makeExecCallerWasm("/bin/non-exec", ["/bin/non-exec"], true);
    const execBadFmt = await makeExecCallerWasm("/bin/bad-fmt", ["/bin/bad-fmt"], true);

    await writeExecutable(owner, "/bin/pid-target", targetPid, 0o755);
    await writeExecutable(owner, "/bin/cat", wasiCat(), 0o755);
    await writeExecutable(owner, "/scripts/cat-me", "#!/bin/cat\nexec-shebang-ok\n", 0o755);
    await owner.filesystem.writeFile("/bin/non-exec", targetPid);
    await writeExecutable(owner, "/bin/bad-fmt", "not-wasm\n", 0o755);
    await writeExecutable(owner, "/bin/exec-wasm", execWasm, 0o755);
    await writeExecutable(owner, "/bin/exec-shebang", execShebang, 0o755);
    await writeExecutable(owner, "/bin/exec-denied", execDenied, 0o755);
    await writeExecutable(owner, "/bin/exec-bad-fmt", execBadFmt, 0o755);

    const shell = await createProgramShell(owner, tables);

    // Same-PID exec into unregistered +x Wasm.
    const spawned = await shell.spawn("/bin/exec-wasm", ["/bin/exec-wasm"]);
    expect(await spawned.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(shell.output.join("")).toBe(`pid=${spawned.pid}`);

    // Same-PID exec into unregistered +x shebang script.
    shell.output.length = 0;
    expect(await shell.exec("/bin/exec-shebang", ["/bin/exec-shebang"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("#!/bin/cat\nexec-shebang-ok\n");

    // Precommit failures return exact negative WASI errno to caller without killing it.
    expect(await shell.exec("/bin/exec-denied", ["/bin/exec-denied"])).toMatchObject({
      kind: "exited",
      code: 2, // EACCES
    });
    expect(await shell.exec("/bin/exec-bad-fmt", ["/bin/exec-bad-fmt"])).toMatchObject({
      kind: "exited",
      code: 45, // ENOEXEC
    });
  });

  test("enforces header-first inspection, oversize rejection, staging bounds, and revision-bound chunking", async () => {
    const baseV1 = await makeWriterWasm("chunked-v1\n", 1);
    const baseV2 = await makeWriterWasm("chunked-v2\n", 2);
    const largeV1 = padWasmWithCustomSection(baseV1, EXECUTABLE_CHUNK_BYTES * 2 + 4096);
    const largeV2 = padWasmWithCustomSection(baseV2, EXECUTABLE_CHUNK_BYTES * 2 + 8192);
    const smallV1 = baseV1;

    // 1. Oversize Wasm rejected after inspecting <= MAX_SHEBANG_HEADER_BYTES; oversize shebang succeeds.
    const readLog: { path: string; offset: number; length: number }[] = [];
    const oversizeLimit = 1024;
    const hugeHeaderBytes = padWasmWithCustomSection(smallV1, MAX_SHEBANG_HEADER_BYTES + 64);
    const files = new Map<
      string,
      { id: bigint; version: bigint; mode: number; size: number; bytes: Uint8Array }
    >([
      [
        "/bin/huge-wasm",
        {
          id: 1n,
          version: 1n,
          mode: 0o755,
          size: oversizeLimit + 100,
          bytes: hugeHeaderBytes,
        },
      ],
      [
        "/bin/huge-script",
        {
          id: 2n,
          version: 1n,
          mode: 0o755,
          size: oversizeLimit * 100,
          bytes: encoder.encode("#!/bin/small\n" + "x".repeat(512)),
        },
      ],
      [
        "/bin/small",
        {
          id: 3n,
          version: 1n,
          mode: 0o755,
          size: smallV1.byteLength,
          bytes: smallV1,
        },
      ],
    ]);

    const registry = new ExecutableRegistry(
      async (path) => (files.has(path) ? { path, kind: "file" } : undefined),
      undefined,
      {
        limits: {
          maxSourceBytes: oversizeLimit,
          maxStagingBytes: oversizeLimit,
          maxInFlight: 2,
          chunkBytes: EXECUTABLE_CHUNK_BYTES,
        },
        resolve: async (path) => {
          const entry = files.get(path);
          if (!entry) return undefined;
          return {
            path,
            kind: "file",
            id: entry.id,
            version: entry.version,
            size: entry.size,
            mode: entry.mode,
          };
        },
        readChunk: async (path, id, version, offset, length) => {
          readLog.push({ path, offset, length });
          const entry = files.get(path);
          if (!entry || entry.id !== id || entry.version !== version) return undefined;
          return entry.bytes.slice(offset, offset + length);
        },
        compileWasm: async (source) => new WebAssembly.Module(source),
        defaultExecution: {
          kind: "guest",
          launch: () => ({ terminate() {} }),
        },
      },
    );

    await expect(registry.resolve("/bin/huge-wasm", "/")).rejects.toThrow(RangeError);
    const hugeReads = readLog.filter((entry) => entry.path === "/bin/huge-wasm");
    expect(hugeReads.length).toBe(1);
    expect(hugeReads[0]!.offset).toBe(0);
    expect(hugeReads[0]!.length).toBeLessThanOrEqual(MAX_SHEBANG_HEADER_BYTES);

    // Oversize shebang script inspects only the <= 259-byte header and succeeds without staging body.
    readLog.length = 0;
    const shebang = await registry.resolve("/bin/huge-script", "/", () => {}, ["/bin/huge-script"]);
    expect(shebang.kind).toBe("module");
    expect(shebang.argv).toEqual(["/bin/small", "/bin/huge-script"]);
    const scriptReads = readLog.filter((entry) => entry.path === "/bin/huge-script");
    expect(scriptReads.length).toBe(1);
    expect(scriptReads[0]!.length).toBeLessThanOrEqual(MAX_SHEBANG_HEADER_BYTES);

    // 2. Concurrent staging slot & byte budget enforcement returns EAGAIN before copying body.
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let chunkCalls = 0;
    const boundedRegistry = new ExecutableRegistry(
      async (path) => (path === "/bin/a" || path === "/bin/b" ? { path, kind: "file" } : undefined),
      undefined,
      {
        limits: {
          maxSourceBytes: largeV1.byteLength * 2,
          maxStagingBytes: largeV1.byteLength + 100,
          maxInFlight: 1,
          chunkBytes: EXECUTABLE_CHUNK_BYTES,
        },
        resolve: async (path) => ({
          path,
          kind: "file",
          id: path === "/bin/a" ? 10n : 11n,
          version: 1n,
          size: largeV1.byteLength,
          mode: 0o755,
        }),
        readChunk: async (path, _id, _version, offset, length) => {
          chunkCalls++;
          if (path === "/bin/a" && offset > 0) {
            entered.resolve();
            await gate.promise;
          }
          return largeV1.slice(offset, offset + length);
        },
        compileWasm: async (source) => new WebAssembly.Module(source),
        defaultExecution: {
          kind: "guest",
          launch: () => ({ terminate() {} }),
        },
      },
    );

    const first = boundedRegistry.resolve("/bin/a", "/");
    await entered.promise;
    const callsBeforeSecond = chunkCalls;
    await expect(boundedRegistry.resolve("/bin/b", "/")).rejects.toMatchObject({ errno: 6 });
    // Second call inspected header only (1 read) and refused before reserving/reading body chunks.
    expect(chunkCalls).toBe(callsBeforeSecond + 1);
    gate.resolve();
    await first;
    // Budget was released cleanly after settlement; /bin/b now succeeds.
    expect((await boundedRegistry.resolve("/bin/b", "/")).kind).toBe("module");

    // 3. Revision change mid-chunk retries cleanly without joining bytes across revisions;
    //    exhausting retries fails cleanly with EAGAIN.
    let active = { version: 1n, bytes: largeV1 };
    let mutatedOnce = false;
    let compiledSource: Uint8Array | undefined;
    const chunkSizes: number[] = [];
    const revisionRegistry = new ExecutableRegistry(
      async (path) =>
        path === "/bin/mut" || path === "/bin/churn" ? { path, kind: "file" } : undefined,
      undefined,
      {
        limits: DEFAULT_EXECUTABLE_LIMITS,
        resolve: async (path) => ({
          path,
          kind: "file",
          id: path === "/bin/mut" ? 20n : 21n,
          version: path === "/bin/mut" ? active.version : BigInt(Date.now()),
          size: active.bytes.byteLength,
          mode: 0o755,
        }),
        readChunk: async (path, _id, version, offset, length) => {
          chunkSizes.push(length);
          if (path === "/bin/churn") {
            return offset === 0 ? largeV1.slice(0, length) : undefined;
          }
          if (!mutatedOnce && offset > 0) {
            mutatedOnce = true;
            active = { version: 2n, bytes: largeV2 };
          }
          if (version !== active.version) return undefined;
          return active.bytes.slice(offset, offset + length);
        },
        compileWasm: async (source) => {
          compiledSource = source.slice();
          return new WebAssembly.Module(source);
        },
        defaultExecution: {
          kind: "guest",
          launch: () => ({ terminate() {} }),
        },
      },
    );

    await revisionRegistry.resolve("/bin/mut", "/");
    expect(mutatedOnce).toBe(true);
    expect(compiledSource).toEqual(largeV2);
    expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(EXECUTABLE_CHUNK_BYTES);

    await expect(revisionRegistry.resolve("/bin/churn", "/")).rejects.toMatchObject({ errno: 6 });
  });

  test("executes cold persisted Wasm and shebangs without full hydration and retries on mid-chunk mutation", async () => {
    const v1 = padWasmWithCustomSection(
      await makeWriterWasm("cold-v1\n", 0),
      EXECUTABLE_CHUNK_BYTES * 2 + 2048,
    );
    const v2 = padWasmWithCustomSection(
      await makeWriterWasm("cold-v2\n", 5),
      EXECUTABLE_CHUNK_BYTES * 2 + 4096,
    );
    const execOnly = await makeWriterWasm("cold-exec-only\n", 0);
    const cat = wasiCat();

    const fixture = await openColdVfsFixture("persistent", async (client) => {
      await writeExecutableOnClient(client, "/bin/cold-wasm", v1, 0o755);
      await writeExecutableOnClient(client, "/bin/cold-exec-only", execOnly, 0o100);
      await writeExecutableOnClient(client, "/bin/cold-mode-change", execOnly, 0o600);
      await writeExecutableOnClient(client, "/bin/cat", cat, 0o755);
      await writeExecutableOnClient(
        client,
        "/scripts/cold-script",
        encoder.encode("#!/bin/cat\ncold-shebang\n"),
        0o755,
      );
      await writeExecutableOnClient(
        client,
        "/scripts/cold-pre-k1",
        encoder.encode("#!/bin/cat\ncold-adopt\n"),
        0o600,
      );
    });
    coldFixtures.push(fixture);

    const { registry, run } = await createColdHarness(fixture);

    // X_OK is strictly metadata-only: zero whole reads and zero range reads.
    expect((await registry.check("/bin/cold-wasm", "/")).adapter).toBe("preview1");
    expect((await registry.check("/bin/cold-exec-only", "/")).adapter).toBe("preview1");
    expect((await registry.check("/scripts/cold-script", "/")).adapter).toBe("preview1");
    expect(fixture.counters().wholeReads).toBe(0);
    expect(fixture.counters().rangeReads).toBe(0);

    // Multi-chunk cold Wasm runs through Preview 1 worker via bounded readRange with zero whole hydration.
    const wasmRun = await run("/bin/cold-wasm");
    expect(wasmRun.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(wasmRun.output).toBe("cold-v1\n");
    expect(fixture.counters().wholeReads).toBe(0);
    expect(fixture.counters().rangeReads).toBeGreaterThanOrEqual(3);
    for (const range of fixture.counters().ranges) {
      expect(range.length).toBeLessThanOrEqual(EXECUTABLE_CHUNK_BYTES);
    }

    // Execute-only 0100 cold Wasm runs with zero whole hydration while direct readFile fails EACCES.
    fixture.resetCounters();
    expect(
      await rejects(fixture.client.asyncCall("readFile", ["/bin/cold-exec-only"])),
    ).toMatchObject({ errno: 2 });
    const execOnlyRun = await run("/bin/cold-exec-only");
    expect(execOnlyRun.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(execOnlyRun.output).toBe("cold-exec-only\n");
    expect(fixture.counters().wholeReads).toBe(0);

    fixture.resetCounters();
    await expect(registry.check("/bin/cold-mode-change", "/")).rejects.toMatchObject({
      code: "EACCES",
    });
    await setModeOnClient(fixture.client, "/bin/cold-mode-change", 0o100);
    const modeChanged = await run("/bin/cold-mode-change");
    expect(modeChanged.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(modeChanged.output).toBe("cold-exec-only\n");
    expect(fixture.counters().wholeReads).toBe(0);

    // Cold shebang script binds interpreter via bounded header inspection without hydrating the script.
    const scriptRun = await run("/scripts/cold-script");
    expect(scriptRun.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(scriptRun.output).toBe("#!/bin/cat\ncold-shebang\n");

    // Cold pre-K1 0600 script is adopted via publishFile, upgraded to executable, runs, and removes by identity.
    const coldPreK1Bytes = encoder.encode("#!/bin/cat\ncold-adopt\n");
    const coldAdopted = (await fixture.client.asyncCall(
      "publishFile",
      ["/scripts/cold-pre-k1", 0o755, true],
      coldPreK1Bytes,
    )) as { outcome: string; id: bigint; version: bigint };
    expect(coldAdopted.outcome).toBe("adopted");
    const adoptedColdRun = await run("/scripts/cold-pre-k1");
    expect(adoptedColdRun.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(adoptedColdRun.output).toBe("#!/bin/cat\ncold-adopt\n");
    expect(
      await fixture.client.asyncCall("remove", [
        "/scripts/cold-pre-k1",
        false,
        coldAdopted.id,
        coldAdopted.version,
      ]),
    ).toBe(true);

    // Mutating the cold file while a chunk range read is paused triggers clean retry against v2.
    const paused = fixture.pauseNextRange();
    const racing = run("/bin/cold-wasm");
    await paused.entered;
    await writeExecutableOnClient(fixture.client, "/bin/cold-wasm", v2, 0o755);
    paused.release();
    const raced = await racing;
    expect(raced.exit).toMatchObject({ kind: "exited", code: 5 });
    expect(raced.output).toBe("cold-v2\n");
  });

  test("executes cold and mutated executables from a joined multitab peer within frame limits", async () => {
    const v1 = padWasmWithCustomSection(
      await makeWriterWasm("peer-v1\n", 0),
      EXECUTABLE_CHUNK_BYTES * 2 + 2048,
    );
    const v2 = padWasmWithCustomSection(
      await makeWriterWasm("peer-v2\n", 9),
      EXECUTABLE_CHUNK_BYTES * 2 + 4096,
    );
    const cat = wasiCat();

    const fixture = await openColdVfsFixture("multitab-peer", async (client) => {
      await writeExecutableOnClient(client, "/bin/peer-wasm", v1, 0o755);
      await writeExecutableOnClient(client, "/bin/cat", cat, 0o755);
      await writeExecutableOnClient(
        client,
        "/scripts/peer-script",
        encoder.encode("#!/bin/cat\npeer-shebang\n"),
        0o755,
      );
    });
    coldFixtures.push(fixture);

    const { registry, run } = await createColdHarness(fixture);

    // Peer X_OK is metadata-only with zero storage payload reads.
    expect((await registry.check("/bin/peer-wasm", "/")).adapter).toBe("preview1");
    expect(fixture.counters().wholeReads).toBe(0);
    expect(fixture.counters().rangeReads).toBe(0);

    // Peer executes multi-chunk cold Wasm via <= 64 KiB chunks; every wire frame stays below MAX_FRAME_BYTES.
    const peerRun = await run("/bin/peer-wasm");
    expect(peerRun.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(peerRun.output).toBe("peer-v1\n");
    expect(fixture.counters().wholeReads).toBe(0);
    expect(fixture.counters().maxFrameBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(fixture.counters().maxFrameBytes).toBeGreaterThan(0);

    // Peer executes shebang script through Preview 1 interpreter worker.
    const peerScript = await run("/scripts/peer-script");
    expect(peerScript.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(peerScript.output).toBe("#!/bin/cat\npeer-shebang\n");

    // Host mutates the file while peer is paused mid-chunk: peer retries cleanly and runs v2.
    const paused = fixture.pauseNextRange();
    const racing = run("/bin/peer-wasm");
    await paused.entered;
    await writeExecutableOnClient(fixture.hostClient!, "/bin/peer-wasm", v2, 0o755);
    paused.release();
    const raced = await racing;
    expect(raced.exit).toMatchObject({ kind: "exited", code: 9 });
    expect(raced.output).toBe("peer-v2\n");

    // Single-boundary publishFile + identity/revision-conditional remove across joined multitab peer.
    const published = (await fixture.client.asyncCall(
      "publishFile",
      ["/bin/peer-published", 0o755, true],
      v1,
    )) as { outcome: string; id: bigint; version: bigint };
    expect(published.outcome).toBe("created");
    expect(published.id > 0n).toBe(true);
    const peerPublished = await run("/bin/peer-published");
    expect(peerPublished.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(peerPublished.output).toBe("peer-v1\n");
    const adopted = (await fixture.client.asyncCall(
      "publishFile",
      ["/bin/peer-published", 0o755, true],
      v1,
    )) as { outcome: string; id: bigint; version: bigint };
    expect(adopted).toEqual({ outcome: "adopted", id: published.id, version: published.version });
    // After host mutates the file, peer's stale-revision conditional remove returns false.
    await writeExecutableOnClient(fixture.hostClient!, "/bin/peer-published", v2, 0o600);
    expect(
      await fixture.client.asyncCall("remove", [
        "/bin/peer-published",
        false,
        published.id,
        published.version,
      ]),
    ).toBe(false);
    // Exact-byte adoption upgrades the host-written 0600 file to executable and exact identity removes it.
    const upgraded = (await fixture.client.asyncCall(
      "publishFile",
      ["/bin/peer-published", 0o755, true],
      v2,
    )) as { outcome: string; id: bigint; version: bigint };
    expect(upgraded.outcome).toBe("adopted");
    expect(upgraded.id).toBe(published.id);
    expect(upgraded.version !== published.version).toBe(true);
    expect(
      await fixture.client.asyncCall("remove", [
        "/bin/peer-published",
        false,
        upgraded.id,
        upgraded.version,
      ]),
    ).toBe(true);
  });

  test("executes execute-only replacement over stale host-command marker without readFile EACCES", async () => {
    const owner = createTestRuntime();
    const replacementWasm = await makeWriterWasm("exec-only-replaced-cmd\n", 0);
    let hostCommandCalls = 0;

    await owner.programs.onDemand({
      name: "stale-host-cmd",
      programs: [
        {
          path: "/usr/bin/fixture",
          command: {
            load: async () => async () => {
              hostCommandCalls++;
              return 0;
            },
          },
        },
      ],
    });

    const shell = await createProgramShell(owner, tables);

    // 1. Original marker still executes the registered host command.
    const originalMarker = (await owner.filesystem.readFile("/usr/bin/fixture"))!;
    expect(originalMarker.byteLength).toBeGreaterThan(0);
    expect(await shell.access("/usr/bin/fixture")).toBe(0);
    expect(await shell.exec("/usr/bin/fixture", ["fixture"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(hostCommandCalls).toBe(1);

    // 2. Replace marker with an execute-only (0100) Wasm binary (different size than marker).
    await writeExecutable(owner, "/usr/bin/fixture", replacementWasm, 0o100);
    expect(await rejects(owner.filesystem.readFile("/usr/bin/fixture"))).toMatchObject({
      errno: 2,
    });
    expect(await shell.access("/usr/bin/fixture")).toBe(0);
    shell.output.length = 0;
    expect(await shell.exec("/usr/bin/fixture", ["fixture"])).toMatchObject({
      kind: "exited",
      code: 0,
    });
    expect(shell.output.join("")).toBe("exec-only-replaced-cmd\n");
    expect(hostCommandCalls).toBe(1);

    // 3. Same-length execute-only (0100) non-marker file checks marker via readChunk, not readFile,
    //    passes metadata-only X_OK, and fails execution with ENOEXEC rather than EACCES.
    await owner.filesystem.remove("/usr/bin/fixture");
    const sameLengthBad = new Uint8Array(originalMarker.byteLength);
    sameLengthBad.fill(0x58);
    await writeExecutable(owner, "/usr/bin/fixture", sameLengthBad, 0o100);
    expect(await rejects(owner.filesystem.readFile("/usr/bin/fixture"))).toMatchObject({
      errno: 2,
    });
    expect(await shell.access("/usr/bin/fixture")).toBe(0);
    expect(await shell.exec("/usr/bin/fixture", ["fixture"])).toMatchObject({
      kind: "start-failed",
      error: "ENOEXEC",
    });
    expect(hostCommandCalls).toBe(1);

    // 4. Unreadable non-executable (0000) same-length replacement fails both X_OK and spawn with EACCES.
    await setModeOnRuntime(owner, "/usr/bin/fixture", 0o000);
    expect(await shell.access("/usr/bin/fixture")).toBe(-2);
    expect(await shell.exec("/usr/bin/fixture", ["fixture"])).toMatchObject({
      kind: "start-failed",
      error: "EACCES",
    });
    expect(hostCommandCalls).toBe(1);
  });

  test("bounds revision retries at a stale host-command path to MAX_REVISION_RETRIES without recursion", async () => {
    const marker = encoder.encode("host-marker\n");
    const wasmBytes = padWasmWithCustomSection(
      await makeWriterWasm("churn\n", 0),
      EXECUTABLE_CHUNK_BYTES + 1024,
    );

    // Case A: replacement size differs from marker; snapshot body read fails revision on every attempt.
    let resolveCountA = 0;
    const registryA = new ExecutableRegistry(
      async (path) => (path === "/usr/bin/stale" ? { path, kind: "file" } : undefined),
      async () => {
        throw new FilesystemError(2, "readFile should not be needed");
      },
      {
        limits: DEFAULT_EXECUTABLE_LIMITS,
        resolve: async (path) => {
          resolveCountA++;
          if (path !== "/usr/bin/stale") return undefined;
          return {
            path,
            kind: "file",
            id: 50n,
            version: BigInt(resolveCountA),
            size: wasmBytes.byteLength,
            mode: 0o100,
          };
        },
        readChunk: async (_path, _id, _version, offset, length) =>
          offset === 0 ? wasmBytes.slice(0, length) : undefined,
        compileWasm: async (source) => new WebAssembly.Module(source),
        defaultExecution: { kind: "guest", launch: () => ({ terminate() {} }) },
      },
    );
    registryA.register("/usr/bin/stale", {
      command: { marker, load: async () => async () => 0 },
    });
    expect(await rejects(registryA.resolve("/usr/bin/stale", "/"))).toMatchObject({ errno: 6 });
    expect(resolveCountA).toBe(MAX_REVISION_RETRIES);

    // Case B: replacement has same size as marker and marker chunk read changes on every attempt.
    let resolveCountB = 0;
    const registryB = new ExecutableRegistry(
      async (path) => (path === "/usr/bin/stale-same" ? { path, kind: "file" } : undefined),
      undefined,
      {
        limits: DEFAULT_EXECUTABLE_LIMITS,
        resolve: async (path) => {
          resolveCountB++;
          if (path !== "/usr/bin/stale-same") return undefined;
          return {
            path,
            kind: "file",
            id: 51n,
            version: BigInt(resolveCountB),
            size: marker.byteLength,
            mode: 0o100,
          };
        },
        readChunk: async () => undefined,
        compileWasm: async (source) => new WebAssembly.Module(source),
        defaultExecution: { kind: "guest", launch: () => ({ terminate() {} }) },
      },
    );
    registryB.register("/usr/bin/stale-same", {
      command: { marker, load: async () => async () => 0 },
    });
    expect(await rejects(registryB.resolve("/usr/bin/stale-same", "/"))).toMatchObject({
      errno: 6,
    });
    expect(resolveCountB).toBe(MAX_REVISION_RETRIES);
  });
});
