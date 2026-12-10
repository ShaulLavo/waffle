import { detachKernelDescriptors } from "./fixtures/kernel-less-filesystem.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Wasi } from "../core/wasi.js";
import { TestVfs, createTestVfsPair } from "./vfs-test-fs.js";
import {
  adoptLinkPlan,
  instantiateLinkPlan,
  linkedWorkerHooks,
  PreparedLinkPlan,
  prepareLinkPlan,
  type LinkPlanSource,
  type SharedLinkPlan,
} from "../link/index.js";
import { compileInterruptible } from "../interrupt/loader.js";
import { bootstrap, type RuntimeWorkerRequest } from "../browser/worker.js";
import type { ProcessContext } from "../proc/types.js";
import { inspectProfile } from "../link/metadata.js";
import { nodeWorkerTransfers } from "./fixtures/node-worker-transfers.js";
import { wireLinkPlan } from "./fixtures/link-wire-plan.js";
import { noRootRecord } from "./fixtures/unused-process-filesystem.js";

const u32 = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) + 128].concat(u32(Math.floor(n / 128)));
const text = (s: string) =>
  u32(new TextEncoder().encode(s).length).concat(Array.from(new TextEncoder().encode(s)));
const vector = (items: readonly number[][]) => u32(items.length).concat(items.flat());
const section = (id: number, bytes: number[]) => [id].concat(u32(bytes.length), bytes);
const binary = (...sections: number[][]) =>
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(sections.flat()));
const type = (args: number[], result: number[] = []) =>
  [0x60].concat(vector(args.map((x) => [x])), vector(result.map((x) => [x])));
const exp = (name: string, kind: number, index: number) => text(name).concat([kind], u32(index));
const imp = (ns: string, name: string, descriptor: number[]) =>
  text(ns).concat(text(name), descriptor);
const body = (ops: number[], locals: number[] = [0]) => {
  const bytes = locals.concat(ops, [0x0b]);
  return u32(bytes.length).concat(bytes);
};
const global = (mutable: boolean, value: number) =>
  [0x7f, Number(mutable), 0x41].concat(u32(value), [0x0b]);

function core(
  options: {
    pages?: number;
    reserve?: number[];
    aliases?: readonly [string, number][];
    addParameter?: 0x7f | 0x7e;
    addResult?: 0x7f | 0x7e;
    stackMutable?: boolean;
    stackBounds?: readonly [number, number];
  } = {},
): Uint8Array<ArrayBuffer> {
  const bounds = options.stackBounds ?? [0, 65536];
  return binary(
    section(
      1,
      vector([
        type([]),
        type([0x7f, 0x7f], [0x7f]),
        type([options.addParameter ?? 0x7f], [options.addResult ?? 0x7f]),
      ]),
    ),
    section(2, vector([imp("env", "check", [0, 0])])),
    section(3, vector([[1], [2], [0], [0], [2]])),
    section(4, [1, 0x70, 1, 1, 32]),
    section(5, [1, 1].concat(u32(options.pages ?? 2), u32(128))),
    section(
      6,
      vector([
        global(options.stackMutable ?? true, 65536),
        global(true, 1024),
        global(false, 32),
        global(false, 40),
        global(false, 48),
        global(true, 0),
        global(false, bounds[0]),
        global(false, bounds[1]),
      ]),
    ),
    section(
      7,
      vector(
        [
          exp("check", 0, 0),
          exp("memory", 2, 0),
          exp("__indirect_function_table", 1, 0),
          exp("__stack_pointer", 3, 0),
          exp("stdout", 3, 2),
          exp("_CLOCK_MONOTONIC", 3, 3),
          exp("errno", 3, 4),
          exp("initialized", 3, 5),
          exp("__stack_low", 3, 6),
          exp("__stack_high", 3, 7),
          exp("bun_core_alloc", 0, 1),
          exp("add", 0, 2),
          exp("_start", 0, 3),
          exp("init", 0, 4),
          exp("invoke", 0, 5),
        ].concat((options.aliases ?? []).map(([name, index]) => exp(name, 0, index))),
      ),
    ),
    section(
      10,
      vector([
        // Round core's bump up to align, advance by size, return the reserved pointer.
        body(
          options.reserve ?? [
            0x23, 1, 0x20, 1, 0x6a, 0x41, 1, 0x6b, 0x20, 1, 0x41, 1, 0x6b, 0x41, 0x7f, 0x73, 0x71,
            0x22, 2, 0x20, 0, 0x6a, 0x24, 1, 0x20, 2,
          ],
          [1, 1, 0x7f],
        ),
        body(
          [0x10, 0, 0x20, 0].concat(
            options.addParameter === 0x7e ? [0xa7] : [],
            [0x41, 7, 0x6a],
            options.addResult === 0x7e ? [0xac] : [],
          ),
        ),
        body([0x10, 0]),
        body([0x23, 5, 0x41, 1, 0x6a, 0x24, 5]),
        body([0x20, 0, 0x41, 1, 0x11, 2, 0]),
      ]),
    ),
  );
}
function side(
  got = "errno",
  namespace = "GOT.mem",
  alignment = 4,
  options: {
    relocationCheck?: boolean;
    aliases?: readonly [string, number][];
    dylink?: number[];
    addName?: string;
    addModule?: string;
    gotDescriptor?: number[];
    baseMutable?: boolean;
    globalInitializer?: number[];
    dataSegments?: number[][];
  } = {},
): Uint8Array<ArrayBuffer> {
  return binary(
    section(0, text("dylink.0").concat([1, 4, 16, alignment, 1, 0], options.dylink ?? [])),
    section(1, vector([type([]), type([0x7f], [0x7f])])),
    section(
      2,
      vector([
        imp("env", "check", [0, 0]),
        imp(options.addModule ?? "env", options.addName ?? "add", [0, 1]),
        imp("env", "memory", [2, 1, 1].concat(u32(128))),
        imp("env", "__indirect_function_table", [1, 0x70, 1, 0, 32]),
        imp("env", "__memory_base", [3, 0x7f, Number(options.baseMutable ?? false)]),
        imp("env", "__table_base", [3, 0x7f, 0]),
        imp("env", "__stack_pointer", [3, 0x7f, 1]),
        imp(namespace, got, options.gotDescriptor ?? [3, 0x7f, 1]),
      ]),
    ),
    section(3, vector([[1], [0], [0]])),
    ...(options.globalInitializer
      ? [section(6, vector([[0x7f, 0].concat(options.globalInitializer)]))]
      : []),
    section(
      7,
      vector(
        [
          exp("run", 0, 2),
          exp("init", 0, 3),
          exp("__wasm_apply_data_relocs", 0, 4),
          exp("stack", 3, 2),
          exp("got", 3, 3),
        ].concat((options.aliases ?? []).map(([name, index]) => exp(name, 0, index))),
      ),
    ),
    section(9, [1, 0, 0x23, 1, 0x0b, 1, 2]),
    section(
      10,
      vector([
        body([
          0x10, 0, 0x23, 2, 0x41, 16, 0x6b, 0x24, 2, 0x20, 0, 0x10, 1, 0x23, 2, 0x41, 16, 0x6a,
          0x24, 2,
        ]),
        body([0x10, 0, 0x23, 0, 0x41, 4, 0x6a, 0x41, 0xe3, 0, 0x36, 2, 0]),
        body(
          (options.relocationCheck ? [0x10, 0] : []).concat([
            0x23, 0, 0x41, 8, 0x6a, 0x23, 1, 0x36, 2, 0,
          ]),
        ),
      ]),
    ),
    section(11, vector(options.dataSegments ?? [[0, 0x23, 0, 0x0b, 3, 1, 2, 3]])),
  );
}
function source(): LinkPlanSource {
  const member = (id: string, bytes: Uint8Array) => ({
    id,
    source: bytes,
    cooperative: true as const,
    checkpoint: { module: "env", name: "check" },
    initializeMemory: [],
    initialize: ["init"],
  });
  return {
    core: member("core", core()),
    libraries: [member("engine", side())],
    reserve: "bun_core_alloc",
  };
}
const filesystems: TestVfs[] = [];
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close();
});

function host(checkActive = () => {}, namespaces: WebAssembly.Imports = {}) {
  const fs = new TestVfs();
  filesystems.push(fs);
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    namespaces: { env: { check: checkActive }, ...namespaces },
  });
  return { wasi, checkActive };
}

const importRecord = (module: string, field: string, flags = 0x11) =>
  text(module).concat(text(field), u32(flags));
const importInfo = (...records: number[][]) => section(4, vector(records));

test("weak import metadata binds an exact real core provider and survives readmission", async () => {
  const input = source();
  const dylink = importInfo(importRecord("env", "add"));
  const plan = await prepareLinkPlan({
    ...input,
    libraries: [{ ...input.libraries[0]!, source: side("errno", "GOT.mem", 4, { dylink }) }],
  });
  const group = instantiateLinkPlan(plan, host());
  group.initialize();
  try {
    expect(call(group.entry, "invoke", 5)).toBe(12);
  } finally {
    group.dispose();
  }
  const restored = adoptLinkPlan(structuredClone(plan.shared));
  const readmitted = instantiateLinkPlan(restored, host());
  readmitted.initialize();
  try {
    expect(call(readmitted.entry, "invoke", 5)).toBe(12);
  } finally {
    readmitted.dispose();
  }
});

for (const options of [{ addParameter: 0x7e }, { addResult: 0x7e }] satisfies Parameters<
  typeof core
>[0][]) {
  test(`same-arity core providers with different Wasm types ${JSON.stringify(options)} fail preparation`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({ ...input, core: { ...input.core, source: core(options) } }),
    ).rejects.toThrow("env.add has an incompatible core function signature");
  });
}

for (const weak of [false, true]) {
  test(`missing ${weak ? "weak direct" : "required"} provider fails preparation`, async () => {
    const input = source();
    const dylink = weak ? importInfo(importRecord("env", "absent")) : [];
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [
          {
            ...input.libraries[0]!,
            source: side("errno", "GOT.mem", 4, { dylink, addName: "absent" }),
          },
        ],
      }),
    ).rejects.toThrow(`unresolved ${weak ? "weak direct" : "required"} function env.absent`);
  });
}

test("profile retains qualified function bindings and complete global types", () => {
  const profile = inspectProfile(
    side("errno", "GOT.mem", 4, { dylink: importInfo(importRecord("env", "add")) }),
    "engine",
    true,
  );
  expect(profile.importInfo).toEqual([{ module: "env", name: "add", flags: 0x11 }]);
  expect(profile.functionImports.find((entry) => entry.name === "add")).toEqual({
    module: "env",
    name: "add",
    index: 1,
    binding: "weak",
    params: [0x7f],
    results: [0x7f],
  });
  expect(profile.functionImports.find((entry) => entry.name === "check")?.binding).toBe("required");
  expect(profile.globalImports.find((entry) => entry.module === "GOT.mem")).toEqual({
    module: "GOT.mem",
    name: "errno",
    index: 3,
    value: 0x7f,
    mutable: true,
  });
  const owner = inspectProfile(core(), "core", false);
  expect(owner.globalExports.get("__stack_pointer")).toEqual({ value: 0x7f, mutable: true });
  expect(owner.globalExports.get("errno")).toEqual({ value: 0x7f, mutable: false });
});

for (const flags of [0, 1, 0x10, 0x12, 0x15, 0x31, 0x111, 0x80000011]) {
  test(`unsupported import-info flags ${flags} fail closed`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [
          {
            ...input.libraries[0]!,
            source: side("errno", "GOT.mem", 4, {
              dylink: importInfo(importRecord("env", "add", flags)),
            }),
          },
        ],
      }),
    ).rejects.toThrow("unsupported import-info flags");
  });
}

for (const record of [
  importRecord("env", "absent"),
  importRecord("env", "__stack_pointer"),
  importRecord("GOT.mem", "errno"),
  importRecord("foreign", "add"),
  importRecord("env.part", "add"),
]) {
  test(`unmatched or wrong-kind/module import-info ${record.join()} fails closed`, () => {
    expect(() =>
      inspectProfile(side("errno", "GOT.mem", 4, { dylink: importInfo(record) }), "engine", true),
    ).toThrow("must name an imported env function");
  });
}

for (const flags of [0x11, 0x10]) {
  test(`duplicate/conflicting qualified import-info ${flags} fails closed`, () => {
    const dylink = importInfo(importRecord("env", "add")).concat(
      importInfo(importRecord("env", "add", flags)),
    );
    expect(() => inspectProfile(side("errno", "GOT.mem", 4, { dylink }), "engine", true)).toThrow(
      "duplicate or conflicting import-info env.add",
    );
  });
}

const malformedInfo = [
  { bytes: [1], error: "truncated binary" },
  { bytes: [1, 3, 0x65], error: "truncated section" },
  { bytes: [1].concat(text("env"), [1, 0xff, 0x11]), error: "invalid UTF-8" },
  { bytes: [1, 2, 0xef, 0xbb].concat(text("add"), [0x11]), error: "invalid UTF-8" },
  { bytes: [1].concat(text("env"), text("add"), [0x80]), error: "truncated binary" },
  {
    bytes: [1].concat(text("env"), text("add"), [0x80, 0x80, 0x80, 0x80, 0x10]),
    error: "u32 overflow",
  },
  { bytes: vector([importRecord("env", "add")]).concat([0]), error: "unexpected trailing bytes" },
  { bytes: [2].concat(importRecord("env", "add")), error: "truncated binary" },
];
for (const [index, fixture] of malformedInfo.entries()) {
  test(`malformed import-info record ${index} fails within its payload`, () => {
    expect(() =>
      inspectProfile(
        side("errno", "GOT.mem", 4, { dylink: section(4, fixture.bytes) }),
        "engine",
        true,
      ),
    ).toThrow(fixture.error);
  });
}

test("wrong-kind function provider and immutable core stack fail preparation", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({
      ...input,
      libraries: [
        { ...input.libraries[0]!, source: side("errno", "GOT.mem", 4, { addName: "stdout" }) },
      ],
    }),
  ).rejects.toThrow("core export env.stdout must be a function");
  await expect(
    prepareLinkPlan({ ...input, core: { ...input.core, source: core({ stackMutable: false }) } }),
  ).rejects.toThrow("env.__stack_pointer requires");
});

test("GOT type and base/segment restrictions remain explicit", () => {
  expect(() =>
    inspectProfile(side("errno", "GOT.mem", 4, { gotDescriptor: [3, 0x7e, 1] }), "engine", true),
  ).toThrow("only i32 global imports");
  expect(() =>
    inspectProfile(side("errno", "GOT.mem", 4, { gotDescriptor: [3, 0x7f, 0] }), "engine", true),
  ).toThrow("GOT.mem requires mutable i32");
  expect(() =>
    inspectProfile(side("errno", "GOT.mem", 4, { baseMutable: true }), "engine", true),
  ).toThrow("side bases must be immutable i32");
  const profile = (options: Parameters<typeof side>[3]) =>
    inspectProfile(side("errno", "GOT.mem", 4, options), "engine", true);
  // Extended-const base plus offset, the form wasm-ld emits for PIC data and table addresses.
  expect(() => profile({ globalInitializer: [0x23, 0, 0x41, 1, 0x6a, 0x0b] })).not.toThrow();
  expect(() => profile({ globalInitializer: [0x23, 1, 0x41, 1, 0x6a, 0x0b] })).not.toThrow();
  expect(() => profile({ globalInitializer: [0x23, 2, 0x41, 1, 0x6a, 0x0b] })).toThrow(
    "imported-base relative initializers",
  );
  expect(() => profile({ globalInitializer: [0x23, 0, 0x41, 1, 0x6b, 0x0b] })).toThrow(
    "imported-base relative initializers",
  );
  const segments = (...dataSegments: number[][]) => profile({ dataSegments });
  expect(() =>
    segments([0, 0x23, 0, 0x0b, 1, 1], [0, 0x23, 0, 0x41, 8, 0x6a, 0x0b, 1, 2]),
  ).not.toThrow();
  expect(() =>
    segments([0, 0x23, 0, 0x0b, 4, 1, 2, 3, 4], [0, 0x23, 0, 0x41, 2, 0x6a, 0x0b, 1, 2]),
  ).toThrow("overlapping active side segments");
  expect(() => segments([0, 0x23, 0, 0x41, 15, 0x6a, 0x0b, 2, 1, 2])).toThrow(
    "active segment exceeds dylink.0 reservation",
  );
  expect(() => segments([0, 0x23, 0, 0x41, 0x7f, 0x6a, 0x0b, 1, 1])).toThrow(
    "active segment exceeds dylink.0 reservation",
  );
  expect(() => segments([0, 0x23, 2, 0x0b, 1, 1])).toThrow("imported base global");
});
function call(instance: WebAssembly.Instance, name: string, ...args: number[]): number {
  const fn = instance.exports[name];
  if (typeof fn !== "function") throw new Error(`missing ${name}`);
  return fn(...args);
}

function expectPoisoned(group: ReturnType<typeof instantiateLinkPlan>, message: string): void {
  expect(() => group.initialize()).toThrow(message);
  expect(group.libraries).toEqual([]);
  expect(() => group.initialize()).toThrow("poisoned");
  group.dispose();
  for (let slot = 1; slot < group.table.length; slot++) expect(group.table.get(slot)).toBeNull();
}

test("actual core and PIC share memory, table, stack and data GOT; init is explicit", async () => {
  const plan = await prepareLinkPlan(source());
  const h = host();
  const group = instantiateLinkPlan(plan, h);
  group.initialize();
  try {
    const lib = group.libraries[0]!;
    expect(lib.memoryBase).toBe(1024);
    expect(lib.tableBase).toBe(1);
    expect(lib.instance.exports.stack).toBe(group.entry.exports.__stack_pointer);
    expect(new Uint8Array(group.memory.buffer, lib.memoryBase, 4)).toEqual(
      new Uint8Array([1, 2, 3, 0]),
    );
    expect(new DataView(group.memory.buffer).getUint32(lib.memoryBase + 8, true)).toBe(1);
    expect(group.entry.exports.initialized).toBeInstanceOf(WebAssembly.Global);
    expect(call(group.entry, "invoke", 5)).toBe(12);
    group.initialize();
    group.initialize();
    expect((group.entry.exports.initialized as WebAssembly.Global).value).toBe(1);
    expect(new DataView(group.memory.buffer).getUint32(lib.memoryBase + 4, true)).toBe(99);
    expect((lib.instance.exports.got as WebAssembly.Global).value).toBe(48);
    expect((lib.instance.exports.stack as WebAssembly.Global).value).toBe(65536);
  } finally {
    group.dispose();
  }
  expect(group.table.get(1)).toBeNull();
});

test("same compiled code has fresh process instances, all source/config bytes are snapshotted", async () => {
  const input = source();
  const pending = prepareLinkPlan(input);
  input.core.source.fill(0);
  input.libraries[0]!.source.fill(0);
  const plan = await pending;
  const first = instantiateLinkPlan(plan, host()),
    second = instantiateLinkPlan(plan, host());
  try {
    expect(first.memory).not.toBe(second.memory);
    expect(first.table).not.toBe(second.table);
    expect(first.entry.exports.__stack_pointer).not.toBe(second.entry.exports.__stack_pointer);
    first.initialize();
    expect((second.entry.exports.initialized as WebAssembly.Global).value).toBe(0);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("side ranges are nonzero/nonoverlapping and GOT cells are shared across libraries", async () => {
  const input = source();
  const plan = await prepareLinkPlan({
    ...input,
    libraries: input.libraries.concat([{ ...input.libraries[0]!, id: "second" }]),
  });
  const group = instantiateLinkPlan(plan, host());
  group.initialize();
  try {
    const [a, b] = group.libraries;
    expect(b!.memoryBase).toBeGreaterThanOrEqual(a!.memoryBase + a!.memorySize);
    expect(b!.tableBase).toBeGreaterThanOrEqual(a!.tableBase + a!.tableSize);
    expect(a!.instance.exports.got).toBe(b!.instance.exports.got);
  } finally {
    group.dispose();
  }
});

test("cooperative trust, checkpoint import and narrow GOT admission fail closed", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({ ...input, core: { ...input.core, cooperative: false as true } }),
  ).rejects.toThrow("cooperative");
  await expect(
    prepareLinkPlan({
      ...input,
      core: { ...input.core, checkpoint: { module: "env", name: "absent" } },
    }),
  ).rejects.toThrow("checkpoint");
  await expect(
    prepareLinkPlan({ ...input, libraries: [{ ...input.libraries[0]!, source: side("other") }] }),
  ).rejects.toThrow("GOT.mem.other requires a core immutable i32 global export");
  await expect(compileInterruptible(side())).rejects.toThrow();
});

test("cancelled initialization poisons group and never calls later initializer", async () => {
  let active = true;
  const h = host(() => {
    if (!active) throw new Error("cancelled");
  });
  const group = instantiateLinkPlan(await prepareLinkPlan(source()), h);
  active = false;
  expect(() => group.initialize()).toThrow("cancelled");
  expect(() => group.initialize()).toThrow("poisoned");
  expect((group.entry.exports.initialized as WebAssembly.Global).value).toBe(0);
  group.dispose();
});

test("structured-cloned prepared object is refused while shared images adopt", async () => {
  const plan = await prepareLinkPlan(structuredClone(source()));
  const group = instantiateLinkPlan(plan, host());
  try {
    group.initialize();
    expect(call(group.entry, "invoke", 3)).toBe(10);
  } finally {
    group.dispose();
  }
  expect(() => instantiateLinkPlan(structuredClone(plan), host())).toThrow("local prepared plan");
});

function linkedNodeWorkerScript(): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  return `const {parentPort,workerData}=require('node:worker_threads');
(async()=>{
 const {bootstrap}=await import(${url("../browser/worker.ts")});
 const {linkedWorkerHooks}=await import(${url("../link/index.ts")});
 const {createTestVfsPair}=await import(${url("./vfs-test-fs.ts")});
 const {detachKernelDescriptors}=await import(${url("./fixtures/kernel-less-filesystem.ts")});
 const connection=createTestVfsPair(), hooks=linkedWorkerHooks();
 const compile=WebAssembly.compile; let compiles=0;
 WebAssembly.compile=(...args)=>{compiles++;return compile(...args)};
 await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
 if(compiles!==1)throw Error('compiler counter control failed');
 compiles=0;
 let initialized=false;
 try {
 await bootstrap({controlGrant:{kind:"unbounded"},...workerData,filesystem:connection.client,args:[],env:{}},{...hooks,
 setup({fs}){detachKernelDescriptors(fs);fs.preopen=()=>1;fs.retain=()=>{};fs.release=()=>{}},
 namespaces(){return {env:{check(){}},test:{check(){}}}},
 instantiated({instance}){if(instance.exports.initialized && instance.exports.initialized.value!==0)throw Error('eager initializer')},
 initialize(context){hooks.initialize(context);initialized=true},
 run({instance}){if(!initialized)throw Error('missing initializer');return instance.exports.invoke ? instance.exports.invoke(5) : (instance.exports._start(),0)}
 },{crossOriginIsolated:true,postMessage:message=>parentPort.postMessage(message)});
 parentPort.postMessage({compiles});
 } finally{connection.client.port.close();connection.server.port.close();parentPort.close()}
})().catch(error=>{parentPort.postMessage({error:String(error)});parentPort.close()});`;
}

for (const kind of ["ordinary", "adopted root"]) {
  test(`real ${kind} worker adopts modules with zero compilation`, async () => {
    const { Worker } = await import("node:worker_threads");
    const { groupLinkProgram } = await import("./fixtures/group-link-program.js");
    const plan = await prepareLinkPlan(source());
    const root = kind === "adopted root" ? await rootAdmissionFixture() : undefined;
    const program = root
      ? await groupLinkProgram()
      : { module: plan.entryModule, linkPlan: plan.shared };
    const admitted = root?.broker.admitRootMemoryGroup(root.root.pid, program);
    const worker = new Worker(linkedNodeWorkerScript(), {
      eval: true,
      workerData: { ...program, ...(admitted ? { memoryGroup: admitted.request } : {}) },
      transferList: admitted ? nodeWorkerTransfers(admitted.transfer) : [],
    });
    const messages: unknown[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        worker.on("message", (message) => messages.push(message));
        worker.once("error", reject);
        worker.once("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)),
        );
      });
      expect(messages).toContainEqual({ compiles: 0 });
      expect(messages).toContainEqual({
        type: "exit",
        code: kind === "ordinary" ? 12 : 0,
        signal: undefined,
        sleep: "atomics",
      });
      expect(
        messages.some(
          (message) => typeof message === "object" && message !== null && "error" in message,
        ),
      ).toBe(false);
    } finally {
      await worker.terminate();
      admitted?.stopped();
      await root?.broker.dispose();
    }
  });
}

test("shared metadata and adopted snapshots cannot mutate an existing plan", async () => {
  const plan = await prepareLinkPlan(source());
  const received = structuredClone(plan.shared);
  const restored = adoptLinkPlan(received);
  expect(plan.shared).toBe(plan.shared);
  expect(Object.isFrozen(plan.shared)).toBe(true);
  wireLinkPlan(received).reserve = "absent";
  for (const local of [plan, restored]) {
    const group = instantiateLinkPlan(local, host());
    try {
      group.initialize();
      expect(call(group.entry, "invoke", 1)).toBe(8);
    } finally {
      group.dispose();
    }
  }
});

for (const symbol of ["stdout", "_CLOCK_MONOTONIC", "errno"]) {
  test(`observed data GOT ${symbol} resolves to core's actual data address`, async () => {
    const input = source();
    const plan = await prepareLinkPlan({
      ...input,
      libraries: [{ ...input.libraries[0]!, source: side(symbol) }],
    });
    const group = instantiateLinkPlan(plan, host());
    group.initialize();
    try {
      const coreSymbol = group.entry.exports[symbol];
      const imported = group.libraries[0]!.instance.exports.got;
      expect(coreSymbol).toBeInstanceOf(WebAssembly.Global);
      expect(imported).toBeInstanceOf(WebAssembly.Global);
      expect((imported as WebAssembly.Global).value).toBe((coreSymbol as WebAssembly.Global).value);
    } finally {
      group.dispose();
    }
  });
}

test("core reserves a real nonzero four-MiB aligned static range", async () => {
  const input = source();
  const plan = await prepareLinkPlan({
    ...input,
    core: { ...input.core, source: core({ pages: 128 }) },
    libraries: [{ ...input.libraries[0]!, source: side("errno", "GOT.mem", 22) }],
  });
  const group = instantiateLinkPlan(plan, host());
  group.initialize();
  try {
    expect(group.libraries[0]!.memoryBase).toBe(4 * 1024 * 1024);
    group.initialize();
  } finally {
    group.dispose();
  }
});

for (const [pointer, message] of [
  [0, "reservation failed"],
  [1025, "unaligned"],
  [1048576, "out of bounds"],
] as const) {
  test(`invalid core reservation ${pointer} fails before side initialization`, async () => {
    const input = source();
    const plan = await prepareLinkPlan({
      ...input,
      core: { ...input.core, source: core({ reserve: [0x41].concat(u32(pointer)) }) },
    });
    const group = instantiateLinkPlan(plan, host());
    expectPoisoned(group, message);
  });
}

test("overlapping core reservations reject the second library and clear table slots", async () => {
  const input = source();
  const plan = await prepareLinkPlan({
    ...input,
    core: { ...input.core, source: core({ reserve: [0x41].concat(u32(1024)) }) },
    libraries: input.libraries.concat([{ ...input.libraries[0]!, id: "second" }]),
  });
  const group = instantiateLinkPlan(plan, host());
  expectPoisoned(group, "overlaps engine");
});

test("GOT.func without a function provider and true Wasm start fail before any instance", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({
      ...input,
      libraries: [{ ...input.libraries[0]!, source: side("errno", "GOT.func") }],
    }),
  ).rejects.toThrow("core export GOT.func.errno must be a function");
  await expect(
    prepareLinkPlan({
      ...input,
      libraries: [{ ...input.libraries[0]!, source: side("errno", "GOT.other") }],
    }),
  ).rejects.toThrow("unsupported GOT.other.errno");
  await expect(
    prepareLinkPlan({
      ...input,
      core: {
        ...input.core,
        source: new Uint8Array(Array.from(input.core.source).concat(section(8, [3]))),
      },
    }),
  ).rejects.toThrow("true Wasm start");
  await expect(
    prepareLinkPlan({
      ...input,
      libraries: [{ ...input.libraries[0]!, source: side("absent", "GOT.func") }],
    }),
  ).rejects.toThrow("GOT.func.absent requires a core or same-side function export");
});

const sideMemory = imp("env", "memory", [2, 1, 1].concat(u32(128)));
const sideTable = imp("env", "__indirect_function_table", [1, 0x70, 1, 0, 32]);
const sideStack = imp("env", "__stack_pointer", [3, 0x7f, 1]);
const sideLinking = section(0, text("dylink.0").concat([1, 4, 16, 4, 1, 0]));
const layoutCases: readonly (readonly [string, number[][], boolean, string])[] = [
  [
    "renamed table import",
    [sideLinking, section(2, vector([sideMemory, imp("env", "table", [1, 0x70, 1, 0, 32])]))],
    true,
    "side table must import env.__indirect_function_table",
  ],
  [
    "renamed memory import",
    [sideLinking, section(2, vector([imp("env", "mem", [2, 1, 1].concat(u32(128))), sideTable]))],
    true,
    "side memory must import env.memory",
  ],
  [
    "second memory import",
    [sideLinking, section(2, vector([sideMemory, sideMemory, sideTable]))],
    true,
    "multiple memories/tables are unsupported",
  ],
  [
    "missing table import",
    [sideLinking, section(2, vector([sideMemory, sideStack]))],
    true,
    "side requires one imported memory and table",
  ],
  ["missing import section", [sideLinking], true, "side requires imports"],
  [
    "missing stack pointer",
    [sideLinking, section(2, vector([sideMemory, sideTable]))],
    true,
    "side must import the core stack pointer",
  ],
  [
    "defined table",
    [
      sideLinking,
      section(2, vector([sideMemory, sideTable, sideStack])),
      section(4, [1, 0x70, 0, 1]),
    ],
    true,
    "side cannot define tables or memory",
  ],
  ["duplicate known section", [section(1, [0]), section(1, [0])], false, "duplicate section 1"],
  ["second dylink.0", [sideLinking, sideLinking], true, "unsupported custom section dylink.0"],
  [
    "linking custom section",
    [section(0, text("linking"))],
    false,
    "unsupported custom section linking",
  ],
  ["exception tag section", [section(13, [0])], false, "exception tags are unsupported"],
  ["side without dylink.0", [], true, "side requires dylink.0"],
  [
    "plain core importing memory",
    [section(2, vector([sideMemory]))],
    false,
    "core must define its own memory and table",
  ],
  [
    "tag import",
    [section(2, vector([imp("env", "tag", [4, 0, 0])]))],
    false,
    "tags and unknown import kinds are unsupported",
  ],
];
for (const [label, sections, isSide, message] of layoutCases)
  test(`module layout rejects ${label}`, () => {
    expect(() => inspectProfile(binary(...sections), "engine", isSide)).toThrow(message);
  });

for (const member of ["core", "engine"]) {
  test(`duplicate ${member} initializers reject during preparation`, async () => {
    const input = source();
    const target = member === "core" ? input.core : input.libraries[0]!;
    const repeated = { ...target, initialize: ["init", "init"] };
    const changed =
      member === "core" ? { ...input, core: repeated } : { ...input, libraries: [repeated] };
    await expect(prepareLinkPlan(changed)).rejects.toThrow("duplicate initializer");
    await expect(prepareLinkPlan(structuredClone(changed))).rejects.toThrow(
      "duplicate initializer",
    );
  });
}

for (const name of ["_start", "entry_alias"]) {
  test(`command entry ${name} cannot be scheduled as an initializer`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({
        ...input,
        core: {
          ...input.core,
          source: core({ aliases: [["entry_alias", 3]] }),
          initializeMemory: [],
          initialize: [name],
        },
      }),
    ).rejects.toThrow("command entry");
  });
}

for (const name of ["__wasm_apply_data_relocs", "reloc_alias"]) {
  test(`relocation ${name} must be a memory stage`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [
          {
            ...input.libraries[0]!,
            source: side("errno", "GOT.mem", 4, { aliases: [["reloc_alias", 4]] }),
            initializeMemory: [],
            initialize: [name],
          },
        ],
      }),
    ).rejects.toThrow("must be a memory stage");
  });
}

test("constructor aliases cannot schedule the same function twice", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({
      ...input,
      core: {
        ...input.core,
        source: core({ aliases: [["init_alias", 4]] }),
        initializeMemory: [],
        initialize: ["init", "init_alias"],
      },
    }),
  ).rejects.toThrow("duplicate initializer");
});

test("finish reentered by the final relocation clears linked table slots", async () => {
  const input = source();
  const plan = await prepareLinkPlan({
    ...input,
    libraries: [
      { ...input.libraries[0]!, source: side("errno", "GOT.mem", 4, { relocationCheck: true }) },
    ],
  });
  const connection = createTestVfsPair();
  const hooks = linkedWorkerHooks();
  const messages: unknown[] = [];
  let table: WebAssembly.Table | undefined;
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: plan.entryModule,
        linkPlan: plan.shared,
        args: [],
        env: {},
        filesystem: connection.client,
      },
      {
        ...hooks,
        setup({ fs }) {
          detachKernelDescriptors(fs);
          fs.preopen = () => 1;
          fs.retain = (handle) => handle;
          fs.release = () => {};
        },
        namespaces(context) {
          return {
            env: {
              check() {
                context.finish({ code: 23 });
              },
            },
          };
        },
        instantiate(imports, context) {
          const original = context.wasi.imports.bind(context.wasi);
          context.wasi.imports = (module, bindings) => {
            const resolved = original(module, bindings);
            const candidate = resolved.env?.__indirect_function_table;
            if (candidate instanceof WebAssembly.Table) table = candidate;
            return resolved;
          };
          return hooks.instantiate!(imports, context);
        },
        run() {
          throw new Error("must not enter a finished group");
        },
      },
      {
        crossOriginIsolated: true,
        postMessage(message) {
          messages.push(message);
        },
      },
    );
    expect(messages).toContainEqual({
      type: "exit",
      code: 23,
      signal: undefined,
      sleep: "atomics",
    });
    expect(table).toBeInstanceOf(WebAssembly.Table);
    expect(table?.get(1)).toBeNull();
    expect(
      messages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "exit",
      ),
    ).toHaveLength(1);
  } finally {
    hooks.beforeFinish!();
    connection.client.port.close();
    connection.server.port.close();
  }
});

test("qualified bindings do not collide when module and field contain dots", () => {
  const dylink = importInfo(importRecord("env", "part.add"));
  expect(() =>
    inspectProfile(
      side("errno", "GOT.mem", 4, {
        addModule: "env.part",
        dylink,
      }),
      "engine",
      true,
    ),
  ).toThrow("must name an imported env function");
});

test("foreign function imports retain their host namespace instead of binding to core", async () => {
  const input = source();
  const bytes = side("errno", "GOT.mem", 4, { addModule: "foreign" });
  const profile = inspectProfile(bytes, "engine", true);
  expect(profile.functionImports.find((entry) => entry.name === "add")?.module).toBe("foreign");
  await prepareLinkPlan({ ...input, libraries: [{ ...input.libraries[0]!, source: bytes }] });
});

test("oversized import-info subsection cannot read the following sections", () => {
  const dylink = [4].concat(u32(1000000), [1]);
  expect(() => inspectProfile(side("errno", "GOT.mem", 4, { dylink }), "engine", true)).toThrow(
    "truncated section",
  );
});

test("weak binding never bypasses exact provider signature checks", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({
      ...input,
      core: { ...input.core, source: core({ addParameter: 0x7e }) },
      libraries: [
        {
          ...input.libraries[0]!,
          source: side("errno", "GOT.mem", 4, {
            dylink: importInfo(importRecord("env", "add")),
          }),
        },
      ],
    }),
  ).rejects.toThrow("env.add has an incompatible core function signature");
});

test("data GOT accepts any typed core address export; absent providers fail", async () => {
  const input = source();
  const prepare = (symbol: string) =>
    prepareLinkPlan({ ...input, libraries: [{ ...input.libraries[0]!, source: side(symbol) }] });
  await expect(prepare("stderr")).rejects.toThrow(
    "GOT.mem.stderr requires a core immutable i32 global export",
  );
  await expect(prepare("initialized")).rejects.toThrow(
    "GOT.mem.initialized requires a core immutable i32 global export",
  );
});

for (const [symbol, bounds, expected] of [
  ["__stack_low", [0, 65536], 0],
  ["__stack_high", [0, 131072], 131072],
  ["__stack_high", [0, 131073], undefined],
  ["stdout", [0, 65536], 32],
] as const) {
  test(`stack bound GOT ${symbol} ${bounds.join("..")} may sit on a memory edge`, async () => {
    const input = source();
    const plan = await prepareLinkPlan({
      ...input,
      core: { ...input.core, source: core({ stackBounds: bounds }) },
      libraries: [{ ...input.libraries[0]!, source: side(symbol) }],
    });
    if (expected === undefined) {
      const group = instantiateLinkPlan(plan, host());
      expectPoisoned(group, "outside core memory");
      return;
    }
    const group = instantiateLinkPlan(plan, host());
    group.initialize();
    expect((group.libraries[0]!.instance.exports.got as WebAssembly.Global).value).toBe(expected);
    group.dispose();
  });
}

for (const field of ["hostOnly", "\uFEFFhostOnly"]) {
  test(`leading BOM in a foreign Wasm namespace/field stays exact: ${JSON.stringify(field)}`, async () => {
    const input = source();
    const namespace = "\uFEFFenv";
    const bytes = side("errno", "GOT.mem", 4, { addModule: namespace, addName: field });
    const actual = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).find(
      (entry) => entry.module === namespace && entry.name === field,
    );
    expect(actual).toEqual({ module: namespace, name: field, kind: "function" });
    const plan = await prepareLinkPlan({
      ...input,
      libraries: [{ ...input.libraries[0]!, source: bytes }],
    });
    const profile = inspectProfile(bytes, "engine", true);
    const imported = profile.functionImports.find((entry) => entry.name === field);
    expect(imported?.module).toBe(actual?.module);
    expect(imported?.name).toBe(actual?.name);
    const group = instantiateLinkPlan(
      plan,
      host(undefined, {
        [namespace]: { [field]: (value: number) => value + 11 },
      }),
    );
    group.initialize();
    try {
      expect(call(group.entry, "invoke", 7)).toBe(18);
    } finally {
      group.dispose();
    }
  });
}

for (const [module, field] of [
  ["\uFEFFenv", "add"],
  ["env", "\uFEFFadd"],
] satisfies readonly [string, string][]) {
  test(`weak metadata must preserve leading BOM identity: ${JSON.stringify([module, field])}`, () => {
    const bytes = side("errno", "GOT.mem", 4, { dylink: importInfo(importRecord(module, field)) });
    expect(WebAssembly.Module.imports(new WebAssembly.Module(bytes))).toContainEqual({
      module: "env",
      name: "add",
      kind: "function",
    });
    expect(() => inspectProfile(bytes, "engine", true)).toThrow(
      "must name an imported env function",
    );
  });
}

for (const field of ["add", "\uFEFFadd"]) {
  test(`matching weak Wasm field and provider preserve every character: ${JSON.stringify(field)}`, async () => {
    const input = source();
    const owner = core({ aliases: field === "add" ? [] : [[field, 2]] });
    const bytes = side("errno", "GOT.mem", 4, {
      addName: field,
      dylink: importInfo(importRecord("env", field)),
    });
    expect(WebAssembly.Module.exports(new WebAssembly.Module(owner))).toContainEqual({
      name: field,
      kind: "function",
    });
    const profile = inspectProfile(bytes, "engine", true);
    expect(profile.functionImports.find((entry) => entry.name === field)?.binding).toBe("weak");
    expect(profile.importInfo).toEqual([{ module: "env", name: field, flags: 0x11 }]);
    expect(inspectProfile(owner, "core", false).functions.has(field)).toBe(true);
    const plan = await prepareLinkPlan({
      ...input,
      core: { ...input.core, source: owner },
      libraries: [{ ...input.libraries[0]!, source: bytes }],
    });
    const group = instantiateLinkPlan(plan, host());
    group.initialize();
    try {
      expect(call(group.entry, "invoke", 5)).toBe(12);
    } finally {
      group.dispose();
    }
  });
}

// A side whose `env.<field>` import is also its own defined export, as wasm-ld emits for
// preemptible definitions. Its element segment holds the imported (relayed) function.
function selfSide(
  options: {
    field?: string;
    increment?: number;
    exportIndex?: number;
    got?: boolean;
    alias?: string;
  } = {},
): Uint8Array<ArrayBuffer> {
  const field = options.field ?? "f";
  return binary(
    section(0, text("dylink.0").concat([1, 4, 0, 0, 1, 0])),
    section(1, vector([type([]), type([0x7f], [0x7f])])),
    section(
      2,
      vector(
        [
          imp("env", "check", [0, 0]),
          imp("env", field, [0, 1]),
          imp("env", "memory", [2, 1, 1].concat(u32(128))),
          imp("env", "__indirect_function_table", [1, 0x70, 1, 0, 32]),
          imp("env", "__memory_base", [3, 0x7f, 0]),
          imp("env", "__table_base", [3, 0x7f, 0]),
          imp("env", "__stack_pointer", [3, 0x7f, 1]),
        ].concat(
          options.got ? [imp("GOT.func", field, [3, 0x7f, 1])] : [],
          options.alias ? [imp("GOT.func", options.alias, [3, 0x7f, 1])] : [],
        ),
      ),
    ),
    section(3, vector([[1], [1], [0]])),
    section(
      7,
      vector(
        [exp(field, 0, options.exportIndex ?? 2), exp("entry", 0, 3), exp("init", 0, 4)].concat(
          options.got ? [exp("got", 3, 3)] : [],
          options.alias ? [exp(options.alias, 0, 2), exp("aliasGot", 3, options.got ? 4 : 3)] : [],
        ),
      ),
    ),
    section(9, [1, 0, 0x23, 1, 0x0b, 1, 1]),
    section(
      10,
      vector([
        body([0x20, 0, 0x41, options.increment ?? 1, 0x6a]),
        body([0x20, 0, 0x10, 1]),
        body([]),
      ]),
    ),
  );
}

function selfSource(...libraries: Uint8Array[]): LinkPlanSource {
  const input = source();
  return {
    ...input,
    libraries: libraries.map((bytes, index) => ({
      ...input.libraries[0]!,
      id: `side${index}`,
      source: bytes,
    })),
  };
}

test("a side binds its own defined export through a typed relay when core lacks it", async () => {
  const plan = await prepareLinkPlan(selfSource(selfSide()));
  const group = instantiateLinkPlan(adoptLinkPlan(structuredClone(plan.shared)), host());
  group.initialize();
  try {
    const lib = group.libraries[0]!;
    expect(call(lib.instance, "entry", 7)).toBe(8);
    // The emitted element holds the relayed import; the target slot holds the definition.
    const relay = group.table.get(lib.tableBase);
    expect(relay).not.toBe(lib.instance.exports.f);
    const target = Array.from({ length: group.table.length }, (_, i) => group.table.get(i));
    expect(target.indexOf(lib.instance.exports.f as Function)).toBeGreaterThan(lib.tableBase);
    expect((relay as (value: number) => number)(1)).toBe(2);
  } finally {
    group.dispose();
  }
});

test("core preempts a same-side definition of the same symbol", async () => {
  const group = instantiateLinkPlan(
    await prepareLinkPlan(selfSource(selfSide({ field: "add" }))),
    host(),
  );
  group.initialize();
  try {
    const lib = group.libraries[0]!;
    expect(call(lib.instance, "entry", 7)).toBe(14);
    expect(call(lib.instance, "add", 7)).toBe(8);
  } finally {
    group.dispose();
  }
});

test("a same-side export of an import or of another type is not a definition", async () => {
  await expect(prepareLinkPlan(selfSource(selfSide({ exportIndex: 1 })))).rejects.toThrow(
    "env.f same-side export re-exports an import, not a definition",
  );
  await expect(prepareLinkPlan(selfSource(selfSide({ exportIndex: 4 })))).rejects.toThrow(
    "env.f has an incompatible same-side function signature",
  );
  await expect(
    prepareLinkPlan(selfSource(selfSide({ field: "add", exportIndex: 4 }))),
  ).resolves.toBeDefined();
});

test("function GOT cells address the selected provider in the shared table", async () => {
  const group = instantiateLinkPlan(
    await prepareLinkPlan(
      selfSource(selfSide({ got: true }), selfSide({ field: "add", got: true })),
    ),
    host(),
  );
  group.initialize();
  try {
    const [own, preempted] = group.libraries;
    const cell = (lib: typeof own) => (lib!.instance.exports.got as WebAssembly.Global).value;
    expect(group.table.get(cell(own))).toBe(own!.instance.exports.f);
    expect(group.table.get(cell(preempted))).toBe(group.entry.exports.add);
  } finally {
    group.dispose();
  }
});

test("two sides keep independent same-side definitions and clear their slots", async () => {
  const group = instantiateLinkPlan(
    await prepareLinkPlan(
      selfSource(selfSide({ got: true }), selfSide({ increment: 2, got: true })),
    ),
    host(),
  );
  group.initialize();
  const [a, b] = group.libraries;
  const cells = [a, b].map((lib) => (lib!.instance.exports.got as WebAssembly.Global).value);
  expect(call(a!.instance, "entry", 7)).toBe(8);
  expect(call(b!.instance, "entry", 7)).toBe(9);
  expect(cells[0]).not.toBe(cells[1]);
  group.dispose();
  for (const index of cells) expect(group.table.get(index)).toBeNull();
});

test("same-side function aliases have the same GOT address", async () => {
  const group = instantiateLinkPlan(
    await prepareLinkPlan(selfSource(selfSide({ got: true, alias: "g" }))),
    host(),
  );
  group.initialize();
  try {
    const lib = group.libraries[0]!;
    expect(lib.instance.exports.f).toBe(lib.instance.exports.g);
    const original = lib.instance.exports.got as WebAssembly.Global;
    const alias = lib.instance.exports.aliasGot as WebAssembly.Global;
    expect(alias.value).toBe(original.value);
  } finally {
    group.dispose();
  }
});

test("a wrong-kind core GOT provider cannot fall back to a same-side definition", async () => {
  await expect(prepareLinkPlan(selfSource(selfSide({ alias: "errno" })))).rejects.toThrow(
    "core export GOT.func.errno must be a function",
  );
});

for (const [base, offset, encoded] of [
  [0, -1, [0x7f]],
  [0, 17, [17]],
  [1, 2, [2]],
] as const) {
  test(`relative global ${base} + ${offset} stays in its reservation`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [
          {
            ...input.libraries[0]!,
            source: side("errno", "GOT.mem", 4, {
              globalInitializer: [0x23, base, 0x41].concat(Array.from(encoded), [0x6a, 0x0b]),
            }),
          },
        ],
      }),
    ).rejects.toThrow("relative global exceeds dylink.0 reservation");
  });
}

test("passive relocation ownership is explicit and ordered", async () => {
  const input = source();
  const passive = {
    ...input.libraries[0]!,
    source: side("errno", "GOT.mem", 4, { dataSegments: [[1, 3, 1, 2, 3]] }),
    initializeMemory: ["init", "__wasm_apply_data_relocs"],
    initialize: [],
  };
  const plan = await prepareLinkPlan({ ...input, libraries: [passive] });
  const group = instantiateLinkPlan(plan, host());
  try {
    expect(group.libraries).toEqual([]);
    group.initialize();
    const library = group.libraries[0]!;
    expect(new DataView(group.memory.buffer).getUint32(library.memoryBase + 8, true)).toBe(1);
  } finally {
    group.dispose();
  }
});

for (const [label, initializeMemory, initialize, message] of [
  ["empty memory stages", [], [], "passive data requires declared memory stages"],
  ["unlisted relocation", ["init"], [], "must be a declared memory stage"],
  ["constructor relocation", [], ["__wasm_apply_data_relocs"], "must be a memory stage"],
  ["relocation first", ["__wasm_apply_data_relocs", "init"], [], "cannot precede"],
] as const) {
  test(`passive ${label} fails closed`, async () => {
    const input = source();
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [
          {
            ...input.libraries[0]!,
            source: side("errno", "GOT.mem", 4, { dataSegments: [[1, 3, 1, 2, 3]] }),
            initializeMemory,
            initialize,
          },
        ],
      }),
    ).rejects.toThrow(message);
  });
}

test("relocation aliases share identity across the memory stages", async () => {
  const input = source();
  await expect(
    prepareLinkPlan({
      ...input,
      libraries: [
        {
          ...input.libraries[0]!,
          source: side("errno", "GOT.mem", 4, {
            dataSegments: [[1, 3, 1, 2, 3]],
            aliases: [["reloc_alias", 4]],
          }),
          initializeMemory: ["init", "reloc_alias", "__wasm_apply_data_relocs"],
          initialize: [],
        },
      ],
    }),
  ).rejects.toThrow("duplicate initializer");
});

test("active library relocation is automatic unless declared in memory stages", async () => {
  const input = source();
  const automatic = instantiateLinkPlan(await prepareLinkPlan(input), host());
  try {
    automatic.initialize();
    const library = automatic.libraries[0]!;
    expect(new DataView(automatic.memory.buffer).getUint32(library.memoryBase + 8, true)).toBe(1);
  } finally {
    automatic.dispose();
  }
  const explicit = instantiateLinkPlan(
    await prepareLinkPlan({
      ...input,
      libraries: [
        {
          ...input.libraries[0]!,
          initializeMemory: ["init", "__wasm_apply_data_relocs"],
          initialize: [],
        },
      ],
    }),
    host(),
  );
  try {
    explicit.initialize();
    const library = explicit.libraries[0]!;
    expect(new DataView(explicit.memory.buffer).getUint32(library.memoryBase + 8, true)).toBe(1);
  } finally {
    explicit.dispose();
  }
});

function frozenMetadata(value: unknown): void {
  if (value instanceof WebAssembly.Module || value === null || typeof value !== "object") return;
  expect(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype).toBe(true);
  expect(Object.isFrozen(value)).toBe(true);
  for (const entry of Object.values(value)) frozenMetadata(entry);
}

/** A strict-mode write to a frozen record or a non-writable field throws instead of landing. */
function refusesWrite(target: object, field: string, value: unknown): void {
  expect(target).toBeObject();
  expect(() => {
    (target as Record<string, unknown>)[field] = value;
  }).toThrow(TypeError);
}

test("all shared and adopted metadata is recursively frozen plain data without source bytes", async () => {
  const plan = await prepareLinkPlan(selfSource(selfSide({ got: true, alias: "g" })));
  frozenMetadata(plan.shared);
  const received = structuredClone(plan.shared);
  const adopted = adoptLinkPlan(received);
  frozenMetadata(adopted.shared);
  const before = structuredClone(plan.shared);
  const coreImage = Reflect.get(plan.shared, "core");
  const library = Reflect.get(plan.shared, "libraries")[0];
  refusesWrite(coreImage.baseOffsets, "memory", 900);
  refusesWrite(coreImage.initialize, "0", "absent");
  refusesWrite(library.self.targets, "0", "absent");
  refusesWrite(library.self.targetSlots[0], "slot", 100);
  refusesWrite(Reflect.get(plan.shared, "libraries"), "length", 0);
  expect(plan.shared).toEqual(before);
  const receivedLibrary = Reflect.get(received, "libraries")[0];
  receivedLibrary.self.targets[0] = "absent";
  receivedLibrary.self.targetSlots[0].slot = 100;
  receivedLibrary.baseOffsets.memory = 100;
  receivedLibrary.initialize[0] = "absent";
  Reflect.get(received, "libraries").length = 0;
  const group = instantiateLinkPlan(adopted, host());
  try {
    group.initialize();
    expect(call(group.libraries[0]!.instance, "entry", 10)).toBe(11);
  } finally {
    group.dispose();
  }
});

for (const backing of ["buffer", "view", "shared"] as const) {
  test(`prepare synchronously snapshots ${backing} bytes and small configuration`, async () => {
    const input = source();
    const raw = input.core.source;
    const buffer =
      backing === "shared"
        ? new SharedArrayBuffer(raw.length + 22)
        : new ArrayBuffer(raw.length + 22);
    const bytes = new Uint8Array(buffer, 11, raw.length);
    bytes.set(raw);
    const checkpoint = { ...input.core.checkpoint };
    const initialize = input.core.initialize.slice();
    const member = {
      ...input.core,
      source: backing === "buffer" ? raw : bytes,
      checkpoint,
      initialize,
    };
    const pending = prepareLinkPlan({ ...input, core: member });
    member.source.fill(0);
    checkpoint.name = "absent";
    initialize[0] = "absent";
    const plan = await pending;
    const group = instantiateLinkPlan(adoptLinkPlan(structuredClone(plan.shared)), host());
    try {
      group.initialize();
      expect(call(group.entry, "invoke", 3)).toBe(10);
    } finally {
      group.dispose();
    }
  });
}

test("SAB normalization precedes parsing and uses the same private bytes for compilation", async () => {
  const input = source();
  const shared = new Uint8Array(new SharedArrayBuffer(input.core.source.length));
  shared.set(input.core.source);
  const compile = WebAssembly.compile;
  const seen: unknown[] = [];
  const spy = spyOn(WebAssembly, "compile").mockImplementation((bytes) => {
    shared.fill(0);
    seen.push(bytes);
    if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer))
      throw new Error("expected private Uint8Array compiler input");
    return compile(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  try {
    const plan = await prepareLinkPlan({ ...input, core: { ...input.core, source: shared } });
    expect(seen[0]).toBeInstanceOf(Uint8Array);
    expect((seen[0] as Uint8Array).buffer).toBeInstanceOf(ArrayBuffer);
    expect(seen[1]).toBeInstanceOf(Uint8Array);
    expect((seen[1] as Uint8Array).buffer).toBe(input.libraries[0]!.source.buffer);
    const group = instantiateLinkPlan(plan, host());
    try {
      group.initialize();
      expect(call(group.entry, "invoke", 2)).toBe(9);
    } finally {
      group.dispose();
    }
  } finally {
    spy.mockRestore();
  }
});

test("late byte validation failure starts no member compilation", async () => {
  const input = source();
  const spy = spyOn(WebAssembly, "compile");
  try {
    await expect(
      prepareLinkPlan({
        ...input,
        libraries: [{ ...input.libraries[0]!, initialize: ["absent"] }],
      }),
    ).rejects.toThrow("link engine:");
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

test("compilation observes all rejections immediately and reports the first member in order", async () => {
  const input = source();
  const first = Promise.withResolvers<WebAssembly.Module>();
  let calls = 0;
  const unhandled: unknown[] = [];
  const observer = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", observer);
  const spy = spyOn(WebAssembly, "compile").mockImplementation(() => {
    calls++;
    return calls === 1
      ? first.promise
      : Promise.reject(new WebAssembly.CompileError("second compile"));
  });
  try {
    const pending = prepareLinkPlan(input);
    const rejected = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.reject(new WebAssembly.CompileError("first compile"));
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("link core: first compile");
    expect(calls).toBe(2);
    expect(unhandled).toEqual([]);
  } finally {
    spy.mockRestore();
    process.off("unhandledRejection", observer);
  }
});

test("each explicit preparation owns its compilation and adoption is synchronous with zero compiles", async () => {
  const compile = spyOn(WebAssembly, "compile");
  try {
    const first = await prepareLinkPlan(source());
    const count = compile.mock.calls.length;
    expect(count).toBe(2);
    const second = await prepareLinkPlan(source());
    expect(compile.mock.calls.length).toBe(count * 2);
    expect(second.entryModule).not.toBe(first.entryModule);
    const restored = adoptLinkPlan(structuredClone(first.shared));
    expect(restored).not.toBeInstanceOf(Promise);
    expect(compile.mock.calls.length).toBe(count * 2);
  } finally {
    compile.mockRestore();
  }
});

test("member lookup returns the exact compiled modules without compilation or instantiation", async () => {
  const input = source();
  const compile = WebAssembly.compile;
  const compiled: Promise<WebAssembly.Module>[] = [];
  const compilation = spyOn(WebAssembly, "compile").mockImplementation((bytes) => {
    if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer))
      throw new Error("expected private Uint8Array compiler input");
    const pending = compile(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    compiled.push(pending);
    return pending;
  });
  const instantiate = spyOn(WebAssembly, "instantiate");
  const instance = spyOn(WebAssembly, "Instance");
  const moduleConstructor = WebAssembly.Module;
  WebAssembly.Module = new Proxy(moduleConstructor, {
    construct() {
      throw new Error("unexpected synchronous compilation");
    },
  });
  try {
    const plan = await prepareLinkPlan({
      ...input,
      libraries: input.libraries.concat([{ ...input.libraries[0]!, id: "second" }]),
    });
    const [coreModule, engineModule, secondModule] = await Promise.all(compiled);
    expect(compiled.length).toBe(3);
    if (!coreModule || !engineModule || !secondModule) throw new Error("missing compiled member");
    expect(plan.memberModule("core")).toBe(coreModule);
    expect(plan.memberModule("core")).toBe(plan.entryModule);
    expect(plan.memberModule("engine")).toBe(engineModule);
    expect(plan.memberModule("engine")).toBe(plan.memberModule("engine"));
    expect(plan.memberModule("second")).toBe(secondModule);
    expect(secondModule).not.toBe(engineModule);
    expect(WebAssembly.Module.exports(plan.memberModule("engine"))).toContainEqual({
      name: "run",
      kind: "function",
    });
    const adopted = adoptLinkPlan(plan.shared);
    expect(adopted.memberModule("engine")).toBe(engineModule);
    const cloned = adoptLinkPlan(structuredClone(plan.shared));
    expect(cloned.memberModule("core")).toBe(cloned.entryModule);
    expect(cloned.memberModule("engine")).toBe(cloned.memberModule("engine"));
    expect(compilation).toHaveBeenCalledTimes(3);
    expect(instantiate).not.toHaveBeenCalled();
    expect(instance).not.toHaveBeenCalled();
  } finally {
    compilation.mockRestore();
    instantiate.mockRestore();
    instance.mockRestore();
    WebAssembly.Module = moduleConstructor;
  }
});

test("member lookup rejects unknown ids and unprepared receivers", async () => {
  const plan = await prepareLinkPlan(source());
  for (const id of ["missing", "", "__proto__", "toString"]) {
    expect(() => plan.memberModule(id)).toThrow(`link ${id}: unknown member id`);
    expect(() => adoptLinkPlan(plan.shared).memberModule(id)).toThrow("unknown member id");
  }
  expect(() => PreparedLinkPlan.prototype.memberModule.call(structuredClone(plan), "core")).toThrow(
    "expected a local prepared plan",
  );
});

async function rootAdmissionFixture() {
  const { BrowserProcessBroker } = await import("../browser/process-broker.js");
  const { ProcessIdentityAllocator } = await import("../proc/identity.js");
  const { ProcessTable } = await import("../proc/table.js");
  const { ExecutableRegistry } = await import("../proc/registry.js");
  const { createWorkerProcessTransport } = await import("../proc/worker-client.js");
  const { createTestVfsIdentity } = await import("./vfs-test-fs.js");
  const { testReservations } = await import("./fixtures/shared-memory-platform.js");
  const reservations = testReservations();
  const identities = new ProcessIdentityAllocator();
  const broker = new BrowserProcessBroker({
    reservations,
    identities,
    table: new ProcessTable(identities),
    registry: new ExecutableRegistry(),
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      connect() {
        throw new Error("unexpected filesystem connection");
      },
      revoke() {},
      reap() {},
      async quiesce() {},
    },
    launch() {
      throw new Error("unexpected launch");
    },
  });
  const root = createWorkerProcessTransport({ identity: identities.buffer });
  root.data = { filesystem: createTestVfsIdentity() };
  try {
    await broker.adoptRuntimeRoot(root, { memory: [], stop() {} });
    return { broker, root, reservations };
  } catch (error) {
    await broker.dispose();
    throw error;
  }
}

test("adopted roots reject absent, cloned, forged, adopted, non-PIE and mismatched plans before reservations", async () => {
  const { groupLinkProgram } = await import("./fixtures/group-link-program.js");
  const good = await groupLinkProgram();
  const other = await groupLinkProgram();
  const nonPie = await prepareLinkPlan(source());
  const bad: unknown[] = [
    undefined,
    { module: good.module },
    { linkPlan: {} },
    { module: good.module, linkPlan: {} },
    { module: good.module, linkPlan: structuredClone(good.linkPlan) },
    { module: good.module, linkPlan: adoptLinkPlan(good.linkPlan).shared },
    { module: nonPie.entryModule, linkPlan: nonPie.shared },
    { module: other.module, linkPlan: good.linkPlan },
  ];
  const f = await rootAdmissionFixture();
  try {
    const before = f.reservations.snapshot();
    for (const program of bad) {
      // These deliberately malformed external calls exercise the runtime boundary.
      expect(() =>
        f.broker.admitRootMemoryGroup(
          f.root.pid,
          program as { module: WebAssembly.Module; linkPlan: SharedLinkPlan },
        ),
      ).toThrow("module/linkPlan pair");
      const candidate = program && typeof program === "object" ? program : {};
      // Pair rejection must precede reading the remainder of a launch context.
      expect(() =>
        f.broker.launchWorker<RuntimeWorkerRequest & { readonly linkPlan: unknown }>(
          { pid: f.root.pid } as ProcessContext,
          {
            worker: "unused",
            memoryGroup: "new",
            request: {
              module: Reflect.get(candidate, "module") as WebAssembly.Module,
              linkPlan: Reflect.get(candidate, "linkPlan"),
              args: [],
              env: {},
            },
          },
        ),
      ).toThrow("module/linkPlan pair");
      expect(f.reservations.snapshot()).toEqual(before);
      expect(f.broker.memoryGroups()).toEqual([]);
    }
    const admitted = f.broker.admitRootMemoryGroup(f.root.pid, good);
    admitted.request.port.close();
    admitted.stopped();
    expect(f.broker.memoryGroups()).toEqual([]);
  } finally {
    await f.broker.dispose();
  }
});
