// Runtime registration checks for guest import namespaces (`runtime_fs`, `runtime_proc`,
// `runtime_shm`, and synthetic probe modules). Instantiates the actual host tables so deleted
// keys, alias mutations and dynamic assignments are observed directly instead of guessed from AST.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStandaloneProcessImports } from "../../browser/worker.ts";
import { DescriptorTable } from "../../core/descriptors.ts";
import type { FileSystem } from "../../core/filesystem.ts";
import { Wasi } from "../../core/wasi.ts";
import { createGroupMember } from "../../group/member.ts";
import { MEMBER_CELL_WORDS } from "../../group/protocol.ts";
import { ProcessABI, type ProcessService } from "../../proc/abi.ts";
import type { SignalTransport } from "../../proc/signals.ts";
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

function keysOf(path: string, table: Readonly<Record<string, unknown>>): RuntimeImportSite[] {
  return Object.keys(table).map((name) => ({ name, at: path }));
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
  // Trigger imports() before reading keys too, so any mutation inside imports() is observed.
  const empty = new WebAssembly.Module(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );
  try {
    wasi.imports(empty);
  } catch {
    return [];
  }
  const table = Reflect.get(wasi, "filesystem") as Readonly<Record<string, unknown>> | undefined;
  const keys = table ? Object.keys(table) : [];
  // Prove Wasi.imports actually links every registered key (catches a delete or bypass inside imports()).
  const linked = new Set<string>();
  for (const name of Array.from(new Set(keys.concat(documented)))) {
    try {
      wasi.imports(importProbeModule("runtime_fs", [name]));
      linked.add(name);
    } catch {
      // Unlinked import is omitted so compare() reports it as missing a handler.
    }
  }
  return Array.from(linked, (name) => ({ name, at: "core/wasi.ts" }));
}

function runtimeProcAbiSites(): RuntimeImportSite[] {
  const abi = new ProcessABI({
    processIdentity: { pid: 1, parentPid: 0 },
    memory: () => new WebAssembly.Memory({ initial: 1 }),
    descriptors: new DescriptorTable(),
    fs: stubFs,
    pid: 1,
    service: stubService,
    signals: stubSignals,
  });
  return keysOf("proc/abi.ts", abi.imports);
}

function runtimeProcStandaloneSites(): RuntimeImportSite[] {
  const table = createStandaloneProcessImports({
    checkActive: () => {},
    wasi: () => {
      throw new Error("unused");
    },
    inherited: () => [],
    signal: () => -52,
    interrupted: () => 0,
    fatal: () => 0,
    defaultSignal: () => {},
  });
  return keysOf("browser/worker.ts", table);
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
    return keysOf("group/member.ts", member.imports);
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
      sites.push(...keysOf(path, table as Record<string, unknown>));
  }
  return sites;
}

/** Reads the actual runtime keys registered by each handler module of a guest-import set. */
export async function runtimeImportHandlers(
  handlers: readonly string[],
  symbols: readonly string[],
  documented: readonly string[],
): Promise<RuntimeImportSite[]> {
  const sites: RuntimeImportSite[] = [];
  for (const path of handlers) {
    if (path === "core/wasi.ts") sites.push(...runtimeFsSites(documented));
    else if (path === "proc/abi.ts") sites.push(...runtimeProcAbiSites());
    else if (path === "browser/worker.ts") sites.push(...runtimeProcStandaloneSites());
    else if (path === "group/member.ts") sites.push(...runtimeShmSites());
    else sites.push(...(await moduleSites(path, symbols)));
  }
  return sites;
}
