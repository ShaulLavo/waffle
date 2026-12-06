// Runtime registration checks for guest import namespaces (`runtime_fs`, `runtime_proc`,
// `runtime_shm`, and synthetic probe modules). Drives the actual Worker bootstrap and Wasi
// namespace linking so deleted keys, skipped bindings in `installProcessImports`, alias mutations
// and dynamic assignments are observed directly.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { bootstrap } from "../../browser/worker.ts";
import { DescriptorTable } from "../../core/descriptors.ts";
import type { FileSystem } from "../../core/filesystem.ts";
import { Wasi } from "../../core/wasi.ts";
import { createGroupMember } from "../../group/member.ts";
import { MEMBER_CELL_WORDS } from "../../group/protocol.ts";
import { ProcessABI, type ProcessService } from "../../proc/abi.ts";
import { PipePublicationRegistry } from "../../proc/pipes.ts";
import type { SignalTransport } from "../../proc/signals.ts";
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.ts";
import { allocateVfsIdentity, createIdentityAllocator } from "../../vfs/runtime-bridge.ts";
import { packageRoot } from "./map.ts";

export interface RuntimeImportSite {
  readonly name: string;
  readonly at: string;
}

const stubFs = {
  preopen: () => 0,
  retain: () => {},
} as unknown as FileSystem;

const stubService = {} as unknown as ProcessService;
const stubSignals = {} as unknown as SignalTransport;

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

function linkedNames(wasi: Wasi, moduleName: string, candidates: readonly string[]): string[] {
  const linked: string[] = [];
  for (const name of candidates) {
    try {
      wasi.imports(importProbeModule(moduleName, [name]));
      linked.push(name);
    } catch {
      // Unlinked import is omitted so compare() reports it as missing a handler.
    }
  }
  return linked;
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
  return linkedNames(wasi, "runtime_fs", candidates).map((name) => ({ name, at: "core/wasi.ts" }));
}

function stubFilesystemIdentity() {
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
  });
}

/** Runs the real browser/worker.ts bootstrap and returns the `runtime_proc` keys Wasi actually links. */
async function workerRegisteredProcNames(
  managed: boolean,
  documented: readonly string[],
): Promise<string[]> {
  let observed: string[] = [];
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
        setup({ fs }) {
          fs.preopen = () => 1;
          fs.retain = () => {};
          fs.release = () => {};
          fs.dispose = () => {};
        },
        instantiate(_imports, { wasi }) {
          const opts = Reflect.get(wasi, "opts") as {
            readonly namespaces?: Readonly<Record<string, Record<string, unknown>>>;
          };
          const table = opts.namespaces?.runtime_proc ?? {};
          const candidates = Array.from(new Set(Object.keys(table).concat(documented)));
          observed = linkedNames(wasi, "runtime_proc", candidates);
          return new WebAssembly.Instance(emptyWasm);
        },
        run(context) {
          context.finish({ code: 0 });
          return 0;
        },
      },
      { postMessage() {}, crossOriginIsolated: true },
    );
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
  return observed;
}

function rawProcAbiKeys(): Set<string> {
  const abi = new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory: () => new WebAssembly.Memory({ initial: 1 }),
    descriptors: new DescriptorTable(),
    fs: stubFs,
    pid: 1,
    service: stubService,
    signals: stubSignals,
  });
  return new Set(Object.keys(abi.imports));
}

/**
 * Checks composed `runtime_proc` namespaces through both standalone and managed Worker bootstraps.
 * Every key actually linked in the managed Worker is attributed to `proc/abi.ts` (when registered
 * by `ProcessABI`) and/or `browser/worker.ts` (when registered in the standalone Worker), so both
 * dropped managed registrations (`installProcessImports`) and standalone alias mutations are caught.
 */
async function runtimeProcSites(documented: readonly string[]): Promise<RuntimeImportSite[]> {
  const standalone = new Set(await workerRegisteredProcNames(false, documented));
  const managed = new Set(await workerRegisteredProcNames(true, documented));
  const rawAbi = rawProcAbiKeys();
  const docSet = new Set(documented);
  const sites: RuntimeImportSite[] = [];
  for (const name of standalone) {
    if (managed.has(name) || !docSet.has(name)) sites.push({ name, at: "browser/worker.ts" });
  }
  for (const name of managed) {
    if (rawAbi.has(name)) sites.push({ name, at: "proc/abi.ts" });
    else if (!standalone.has(name)) sites.push({ name, at: "browser/worker/process-bindings.ts" });
  }
  return sites;
}

function runtimeShmSites(): RuntimeImportSite[] {
  const channel = new MessageChannel();
  try {
    const member = createGroupMember(
      {
        memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
        port: channel.port1,
        reply: new SharedArrayBuffer(MEMBER_CELL_WORDS * 4),
        control: new SharedArrayBuffer(64),
        index: 0,
        watches: 0,
        parallelism: 1,
        stackBytes: 0,
      },
      { checkActive: () => {} },
    );
    return Object.keys(member.imports).map((name) => ({ name, at: "group/member.ts" }));
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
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
  if (moduleName === "runtime_proc" && handlers.includes("browser/worker.ts"))
    return runtimeProcSites(documented);
  const sites: RuntimeImportSite[] = [];
  for (const path of handlers) {
    if (path === "core/wasi.ts") sites.push(...runtimeFsSites(documented));
    else if (path === "group/member.ts") sites.push(...runtimeShmSites());
    else sites.push(...(await moduleSites(path, symbols)));
  }
  return sites;
}
