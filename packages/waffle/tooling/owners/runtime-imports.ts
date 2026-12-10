// Runtime registration checks for guest import namespaces (`runtime_fs`, `runtime_proc`,
// `runtime_shm`, and synthetic probe modules). Drives the actual Worker bootstrap and Wasi
// namespace linking so deleted keys, skipped bindings in `installProcessImports`, alias mutations,
// broken guest namespaces and dynamic assignments are observed directly.
import { join } from "node:path";
import { WasmImportModule } from "../../memory/wasm-format.ts";
import { pathToFileURL } from "node:url";
import {
  bootstrap,
  type RuntimeWorkerRequest,
  type WorkerSetupContext,
} from "../../browser/worker.ts";
import type { DescriptorControl, FileSystem } from "../../core/filesystem.ts";
import { Wasi } from "../../core/wasi.ts";
import { installLibcProfile } from "../../core/wasi/libc-profile.ts";
import { MEMBER_CELL_WORDS } from "../../group/protocol.ts";
import { NET_LANE_BYTES } from "../../browser/net/socket-lane-layout.ts";
import { PipePublicationRegistry } from "../../proc/pipes.ts";
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.ts";
import { allocateVfsIdentity, createIdentityAllocator } from "../../vfs/runtime-bridge.ts";
import { packageRoot } from "./map.ts";

export interface RuntimeImportSite {
  readonly name: string;
  readonly at: string;
}

export interface ProcBootstrapSnapshot {
  readonly beforeBindings: ReadonlyMap<string, unknown>;
  readonly beforeLinked: ReadonlySet<string>;
  readonly afterBindings: ReadonlyMap<string, unknown>;
  readonly afterLinked: ReadonlySet<string>;
}

const stubFs = {
  preopen: () => 0,
  retain: () => {},
} as unknown as FileSystem;

function uleb(value: number): number[] {
  const out: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    out.push(byte);
  } while (remaining !== 0);
  return out;
}

function section(id: number, body: readonly number[]): number[] {
  return [id].concat(uleb(body.length), Array.from(body));
}

function utf8Bytes(text: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(text));
  return uleb(bytes.length).concat(bytes);
}

const emptyWasm = new WebAssembly.Module(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
);

/** Minimal valid Wasm module declaring zero-arg function imports `(moduleName, name)`. */
function importProbeModule(moduleName: string, names: readonly string[]): WebAssembly.Module {
  const typeSection = section(1, [1, 0x60, 0, 0]);
  const entries = names.flatMap((name) =>
    utf8Bytes(moduleName).concat(utf8Bytes(name), [0x00, 0x00]),
  );
  const importSection = section(2, uleb(names.length).concat(entries));
  return new WebAssembly.Module(
    new Uint8Array(
      [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(typeSection, importSection),
    ),
  );
}

export function linkedNames(
  wasi: Wasi,
  moduleName: string,
  candidates: readonly string[],
): string[] {
  const linked: string[] = [];
  for (const name of candidates) {
    try {
      const probe = importProbeModule(moduleName, [name]);
      new WebAssembly.Instance(probe, wasi.imports(probe));
      linked.push(name);
    } catch {
      // Unlinked or non-callable import is omitted so compare() reports it as missing a handler.
    }
  }
  return linked;
}

function namespaceTable(wasi: Wasi, moduleName: string): Record<string, unknown> {
  const opts = Reflect.get(wasi, "opts") as {
    readonly namespaces?: Readonly<Record<string, Record<string, unknown>>>;
  };
  return opts.namespaces?.[moduleName] ?? {};
}

function runtimeFsSites(documented: readonly string[]): RuntimeImportSite[] {
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: stubFs,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  try {
    wasi.imports(emptyWasm);
  } catch {
    return [];
  }
  const table = Reflect.get(wasi, "filesystem") as Readonly<Record<string, unknown>> | undefined;
  const candidates = Array.from(new Set(Object.keys(table ?? {}).concat(documented)));
  return linkedNames(wasi, WasmImportModule.RuntimeFs, candidates).map((name) => ({
    name,
    at: "core/wasi.ts",
  }));
}

function runtimeFsExtensionSites(): RuntimeImportSite[] {
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: stubFs,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  installLibcProfile(wasi);
  const table = Reflect.get(wasi, "extension") as Readonly<Record<string, unknown>> | undefined;
  return linkedNames(wasi, WasmImportModule.RuntimeFs, Object.keys(table ?? {})).map((name) => ({
    name,
    at: "core/wasi/libc-profile.ts",
  }));
}

function stubFilesystemIdentity() {
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
  });
}

function stubSetup<R extends RuntimeWorkerRequest>({ fs }: WorkerSetupContext<R>): void {
  // No fs kernel serves this probe's lane, so keep descriptors guest-only instead of asking it for slots.
  const served: { descriptorControl?: DescriptorControl } = fs;
  delete served.descriptorControl;
  fs.preopen = () => 1;
  fs.retain = (handle) => handle;
  fs.release = () => {};
  fs.dispose = () => {};
}

function stubRun(context: { finish(result: { code: number }): void }): number {
  context.finish({ code: 0 });
  return 0;
}

const stubHost = { postMessage() {}, crossOriginIsolated: true };

/**
 * Runs the real browser/worker.ts bootstrap and snapshots `runtime_proc` both at `beforeBindings`
 * (before `installProcessImports`) and at `instantiate` (after installation).
 */
export async function workerProcSnapshot(
  managed: boolean,
  documented: readonly string[],
): Promise<ProcBootstrapSnapshot> {
  let beforeBindings = new Map<string, unknown>();
  let beforeLinked = new Set<string>();
  let afterBindings = new Map<string, unknown>();
  let afterLinked = new Set<string>();
  const transport = managed ? createWorkerProcessTransport() : undefined;
  if (transport) {
    const state = workerProcessState(transport);
    const registry = new PipePublicationRegistry({ wake: state.wake });
    registry.registerProcess(state.pid);
    transport.data = { pipeRegistry: registry.handle() };
  }
  const identity = stubFilesystemIdentity();
  const channel = new MessageChannel();
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: emptyWasm,
        args: ["owners-probe"],
        env: {},
        filesystem: { ...identity, port: channel.port1 },
        ...(transport ? { runtimeProcess: transport } : {}),
      },
      {
        setup: stubSetup,
        beforeBindings({ wasi }) {
          const table = namespaceTable(wasi, WasmImportModule.RuntimeProc);
          beforeBindings = new Map(Object.entries(table));
          beforeLinked = new Set(
            linkedNames(wasi, WasmImportModule.RuntimeProc, Object.keys(table)),
          );
        },
        instantiate(_imports, { wasi }) {
          const table = namespaceTable(wasi, WasmImportModule.RuntimeProc);
          afterBindings = new Map(Object.entries(table));
          const candidates = Array.from(new Set(Object.keys(table).concat(documented)));
          afterLinked = new Set(linkedNames(wasi, WasmImportModule.RuntimeProc, candidates));
          return new WebAssembly.Instance(emptyWasm);
        },
        run: stubRun,
      },
      stubHost,
    );
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
  return { beforeBindings, beforeLinked, afterBindings, afterLinked };
}

/**
 * Attributes `runtime_proc` handlers directly from what the Worker bootstrap linked before and
 * after `installProcessImports`: a standalone key counts as handled by `proc/abi.ts` only when
 * managed installation actually replaced its binding in that same Worker.
 */
export function attributeProcBindings(
  managed: ProcBootstrapSnapshot,
  standaloneLinked: ReadonlySet<string>,
  documented: readonly string[],
): RuntimeImportSite[] {
  const docSet = new Set(documented);
  const sites: RuntimeImportSite[] = [];
  for (const name of managed.afterLinked) {
    const replaced =
      !managed.beforeLinked.has(name) ||
      managed.afterBindings.get(name) !== managed.beforeBindings.get(name);
    if (standaloneLinked.has(name)) sites.push({ name, at: "browser/worker.ts" });
    if (replaced) sites.push({ name, at: "proc/abi.ts" });
  }
  for (const name of standaloneLinked) {
    if (!managed.afterLinked.has(name) && !docSet.has(name))
      sites.push({ name, at: "browser/worker.ts" });
  }
  return sites;
}

async function runtimeProcSites(documented: readonly string[]): Promise<RuntimeImportSite[]> {
  const standalone = await workerProcSnapshot(false, documented);
  const managed = await workerProcSnapshot(true, documented);
  return attributeProcBindings(managed, standalone.afterLinked, documented);
}

/** Runs the real Worker/Wasi group-member registration path and links `runtime_shm`. */
async function runtimeShmSites(documented: readonly string[]): Promise<RuntimeImportSite[]> {
  let observed: string[] = [];
  const identity = stubFilesystemIdentity();
  const fsChannel = new MessageChannel();
  const groupChannel = new MessageChannel();
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: emptyWasm,
        args: ["owners-probe"],
        env: {},
        filesystem: { ...identity, port: fsChannel.port1 },
        linkPlan: undefined,
        memoryGroup: {
          memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
          port: groupChannel.port1,
          reply: new SharedArrayBuffer(MEMBER_CELL_WORDS * 4),
          control: new SharedArrayBuffer(64),
          index: 0,
          watches: 0,
          parallelism: 1,
          stackBytes: 0,
        },
      },
      {
        setup: stubSetup,
        beforeBindings({ wasi, finish }) {
          const table = namespaceTable(wasi, "runtime_shm");
          const candidates = Array.from(new Set(Object.keys(table).concat(documented)));
          observed = linkedNames(wasi, "runtime_shm", candidates);
          finish({ code: 0 });
        },
        run: stubRun,
      },
      stubHost,
    );
  } finally {
    fsChannel.port1.close();
    fsChannel.port2.close();
    groupChannel.port1.close();
    groupChannel.port2.close();
  }
  return observed.map((name) => ({ name, at: "group/member.ts" }));
}

/** Runs the real Worker/Wasi socket-lane registration path and links `runtime_net`. */
async function runtimeNetSites(documented: readonly string[]): Promise<RuntimeImportSite[]> {
  let observed: string[] = [];
  const identity = stubFilesystemIdentity();
  const fsChannel = new MessageChannel();
  const netChannel = new MessageChannel();
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: emptyWasm,
        args: ["owners-probe"],
        env: {},
        filesystem: { ...identity, port: fsChannel.port1 },
        socketLane: {
          lane: new SharedArrayBuffer(NET_LANE_BYTES),
          port: netChannel.port1,
        },
      },
      {
        setup: stubSetup,
        beforeBindings({ wasi, finish }) {
          const table = namespaceTable(wasi, WasmImportModule.RuntimeNet);
          const candidates = Array.from(new Set(Object.keys(table).concat(documented)));
          observed = linkedNames(wasi, WasmImportModule.RuntimeNet, candidates);
          finish({ code: 0 });
        },
        run: stubRun,
      },
      stubHost,
    );
  } finally {
    fsChannel.port1.close();
    fsChannel.port2.close();
    netChannel.port1.close();
    netChannel.port2.close();
  }
  return observed.map((name) => ({ name, at: "browser/worker/socket-abi.ts" }));
}

async function moduleSites(path: string, symbols: readonly string[]): Promise<RuntimeImportSite[]> {
  const url = `${pathToFileURL(join(packageRoot, path)).href}?owners=${Date.now()}`;
  const loaded = (await import(url)) as Record<string, unknown>;
  const sites: RuntimeImportSite[] = [];
  for (const symbol of symbols) {
    if (!Object.hasOwn(loaded, symbol)) continue;
    const raw = loaded[symbol];
    const table = typeof raw === "function" ? (raw as () => unknown)() : raw;
    if (typeof table === "object" && table !== null)
      sites.push(
        ...Object.keys(table as Record<string, unknown>).map((name) => ({ name, at: path })),
      );
  }
  return sites;
}

/** Reads the actual runtime keys registered by each handler module of a guest-import set. */
export async function runtimeImportHandlers(
  moduleName: string,
  handlers: readonly string[],
  symbols: readonly string[],
  documented: readonly string[],
): Promise<RuntimeImportSite[]> {
  if (moduleName === WasmImportModule.RuntimeProc && handlers.includes("browser/worker.ts"))
    return runtimeProcSites(documented);
  const sites: RuntimeImportSite[] = [];
  for (const path of handlers) {
    if (path === "core/wasi.ts") sites.push(...runtimeFsSites(documented));
    else if (path === "core/wasi/libc-profile.ts") sites.push(...runtimeFsExtensionSites());
    else if (path === "group/member.ts") sites.push(...(await runtimeShmSites(documented)));
    else if (path === "browser/worker/socket-abi.ts")
      sites.push(...(await runtimeNetSites(documented)));
    else sites.push(...(await moduleSites(path, symbols)));
  }
  return sites;
}
