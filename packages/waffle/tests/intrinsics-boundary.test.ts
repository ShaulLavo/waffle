import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { Int32Array as UnlistedView } from "./fixtures/intrinsics.ts";
import { ExecutableRegistry } from "../proc/registry.ts";
import { ProcessSupervisor } from "../proc/supervisor.ts";
import { decodeOwnerRequest } from "../proc/owner/request-codec.ts";
import type * as Intrinsics from "../proc/intrinsics.ts";
import {
  enforcedModules,
  payloadExceptions,
  scanAuthorityProject,
} from "../tooling/private-authority.ts";

const root = resolve(import.meta.dir, "..");
const fixture = "tests/fixtures/private-authority-cases.ts";

async function isolatedIntrinsics(
  cryptoHost: { getRandomValues: typeof crypto.getRandomValues; randomUUID?: () => string } = {
    getRandomValues: crypto.getRandomValues.bind(crypto),
  },
) {
  const built = await Bun.build({
    entrypoints: [resolve(root, "proc/intrinsics.ts")],
    target: "browser",
    format: "cjs",
  });
  if (!built.success || !built.outputs[0]) throw new Error("cannot bundle isolated intrinsics");
  const source = (await built.outputs[0].text()).concat(
    "\nglobalThis.captured = { arrayAppend: module.exports.arrayAppend, cryptoRandomUUID: module.exports.cryptoRandomUUID }; globalThis.guestObject = Object;\n",
  );
  const context = {
    module: { exports: {} },
    crypto: cryptoHost,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    EventTarget,
    TextEncoder: class extends TextEncoder {},
    TextDecoder: class extends TextDecoder {},
    captured: undefined as unknown as Pick<typeof Intrinsics, "arrayAppend" | "cryptoRandomUUID">,
    guestObject: undefined as unknown as ObjectConstructor,
  };
  runInNewContext(source, context);
  return context;
}

describe("private process authority builtin boundary", () => {
  test("reused empty arguments stay private across captured native calls", async () => {
    const context = await isolatedIntrinsics({
      getRandomValues: crypto.getRandomValues.bind(crypto),
      randomUUID: crypto.randomUUID.bind(crypto),
    });
    const result: unknown = runInNewContext(
      `
      const api = module.exports;
      const bytes = new Uint8Array(7);
      const ordinary = new ArrayBuffer(9);
      const shared = new SharedArrayBuffer(8, { maxByteLength: 16 });
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 });
      const sharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
      const read = api.wasmMemoryByteLengthReader(memory);
      const readShared = api.wasmMemoryByteLengthReader(sharedMemory);
      const map = new Map([[1, shared]]);
      const controller = new AbortController();
      const define = Object.defineProperty;
      const nativeApply = Reflect.apply;
      let observed = 0;
      const replaced = () => { observed++; throw Error("guest builtin reached"); };
      Reflect.apply = replaced;
      try { Reflect.apply(() => {}, null, []); } catch {}
      if (observed !== 1) throw Error("missing apply canary");
      define(Array.prototype, "0", { configurable: true, get: replaced, set: replaced });
      try { [][0]; } catch {}
      if (observed !== 2) throw Error("missing array-like canary");
      Map.prototype.clear = replaced;
      const typed = Object.getPrototypeOf(Uint8Array.prototype);
      for (const prototype of [typed, ArrayBuffer.prototype, SharedArrayBuffer.prototype])
        define(prototype, "byteLength", { configurable: true, get: replaced });
      define(SharedArrayBuffer.prototype, "maxByteLength", { configurable: true, get: replaced });
      define(WebAssembly.Memory.prototype, "buffer", { configurable: true, get: replaced });
      Array.prototype[Symbol.iterator] = replaced;
      Function.prototype.call = replaced;
      Function.prototype.apply = replaced;
      observed = 0;
      if (api.typedArrayByteLength(bytes) !== 7 || api.arrayBufferLength(ordinary) !== 9)
        throw Error("wrong native lengths");
      const sub = api.typedArraySubarray(bytes, 1, 4);
      if (api.typedArrayByteLength(sub) !== 3) throw Error("wrong native subarray");
      if (!api.isInt32Array(new Int32Array(1)) || api.isInt32Array(bytes))
        throw Error("wrong Int32Array tag");
      if (!api.isBigInt64Array(new BigInt64Array(1)) || api.isBigInt64Array(bytes))
        throw Error("wrong BigInt64Array tag");
      if (api.arrayBufferLength(shared) !== undefined || api.isSharedArrayBuffer(ordinary))
        throw Error("wrong native brands");
      if (!api.isSharedArrayBuffer(shared) || api.sharedArrayBufferByteLength(shared) !== 8 ||
          api.sharedArrayBufferMaxByteLength(shared) !== 16) throw Error("wrong shared lengths");
      api.sharedArrayBufferGrow(shared, 16);
      if (api.sharedArrayBufferByteLength(shared) !== 16) throw Error("shared growth lost");
      api.mapClear(map);
      if (map.size !== 0) throw Error("map not cleared");
      if (api.wasmMemoryByteLength(memory) !== 65536 ||
          api.arrayBufferLength(api.wasmMemoryBuffer(memory)) !== 65536 ||
          read() !== 65536 || readShared() !== 65536) throw Error("wrong memory length");
      memory.grow(0);
      sharedMemory.grow(0);
      if (read() !== 65536 || readShared() !== 65536) throw Error("zero growth lost");
      memory.grow(1);
      sharedMemory.grow(1);
      if (read() !== 131072 || readShared() !== 131072) throw Error("memory growth lost");
      if (api.abortSignalAborted(controller.signal)) throw Error("wrong abort state");
      controller.abort();
      if (!api.abortSignalAborted(controller.signal)) throw Error("abort lost");
      const uuid = api.cryptoRandomUUID();
      if (typeof uuid !== "string" || uuid.length !== 36) throw Error("wrong native UUID");
      if ("noArguments" in api) throw Error("private argument list exported");
      if (observed !== 0) throw Error("private arguments reached guest hooks");
      nativeApply(() => true, null, []);
    `,
      context,
    );
    expect(result).toBe(true);
  });

  test("diagnostic encoding keeps native methods after guest prototype replacement", async () => {
    const context = await isolatedIntrinsics();
    const text = runInNewContext(
      `
      TextEncoder.prototype.encodeInto = () => { throw new Error("guest encoder"); };
      TextDecoder.prototype.decode = () => { throw new Error("guest decoder"); };
      String.prototype.slice = () => { throw new Error("guest slice"); };
      const api = module.exports;
      api.decodeUtf8(api.encodeUtf8Prefix(api.stringSlice("底🙂tail", 0, 3), 7));
    `,
      context,
    );
    expect(text).toBe("底🙂");
  });
  test("captured array appends ignore inherited descriptor fields and replaced defineProperty", async () => {
    const { captured, guestObject } = await isolatedIntrinsics();
    const inherited = () => {
      throw new Error("inherited descriptor field consulted");
    };
    const descriptor = { __proto__: null, configurable: true, get: inherited };
    for (const key of ["get", "set", "value"])
      guestObject.defineProperty(guestObject.prototype, key, descriptor);
    guestObject.defineProperty = inherited;
    const value = {},
      entries: object[] = [];
    captured.arrayAppend(entries, value);
    expect(entries).toEqual([value]);
    expect(Object.getOwnPropertyDescriptor(entries, "0")).toEqual({
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  test("UUID capture retains both its method and crypto receiver", async () => {
    const cryptoHost = {
      getRandomValues: crypto.getRandomValues.bind(crypto),
      randomUUID() {
        expect(this).toBe(cryptoHost);
        return "captured-uuid";
      },
    };
    const context = await isolatedIntrinsics(cryptoHost);
    cryptoHost.randomUUID = () => "guest-uuid";
    context.crypto = {
      getRandomValues: cryptoHost.getRandomValues,
      randomUUID: () => "replaced-crypto-uuid",
    };
    expect(context.captured.cryptoRandomUUID()).toBe("captured-uuid");
  });

  test("actual terminal APIs keep private input and stop captures off replaced builtins", async () => {
    const built = await Bun.build({
      entrypoints: [
        resolve(root, "proc/worker-client.ts"),
        resolve(root, "browser/runtime-terminals.ts"),
      ],
      target: "browser",
      format: "cjs",
    });
    expect(built.success).toBe(true);
    const context: Record<string, unknown> = {
      crypto,
      performance,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MessageChannel,
      MessagePort,
      EventTarget,
      Event,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      processAPI: undefined,
      terminalAPI: undefined,
    };
    for (const output of built.outputs) {
      const exported: unknown = runInNewContext(
        `(function(){const module={exports:{}};${await output.text()};return module.exports;})()`,
        context,
      );
      if (output.path.endsWith("worker-client.js")) context.processAPI = exported;
      if (output.path.endsWith("runtime-terminals.js")) context.terminalAPI = exported;
    }
    const result: unknown = runInNewContext(
      `
      const NativeBytes = Uint8Array;
      let observed = 0;
      const replaced = () => { observed++; throw Error('live terminal builtin reached'); };
      const define = Object.defineProperty;
      const typed = Object.getPrototypeOf(Uint8Array.prototype);
      for (const name of ['buffer','byteOffset','length']) define(typed,name,{configurable:true,get:replaced});
      define(SharedArrayBuffer.prototype,'byteLength',{configurable:true,get:replaced});
      typed.set = replaced;
      typed.subarray = replaced;
      Array.from = replaced;
      Array.prototype.map = replaced;
      Array.prototype.some = replaced;
      Array.prototype[Symbol.iterator] = replaced;
      globalThis.Uint8Array = replaced;
      try { Array.from([]); } catch {}
      if (observed !== 1) throw Error('missing positive canary');
      observed = 0;
      const must = value => { if(value.kind !== 'ok') throw Error(value.code); return value.value; };
      const process = processAPI.createWorkerProcessTransport({capacity:4});
      const input = terminalAPI.createTerminalInput({capacity:4});
      const display = terminalAPI.createTerminalSession({controller:process,geometry:{columns:80,rows:24}});
      const policy = terminalAPI.createTerminalInputPolicy({input});
      const authority = must(terminalAPI.claimTerminalAuthority({identity:display.identity,process,policy,checkActive(){}}));
      const group = must(authority.createGroup({initialMode:'raw'}));
      const member = must(authority.admitExisting({group,pid:process.pid}));
      must(authority.acquire({group,expected:null}));
      const attachment = terminalAPI.attachTerminal({context:member.context,process,policy,checkActive(){}});
      const stream = attachment.resolve(0);
      const bytes = new NativeBytes(3);
      bytes[0]=65; bytes[1]=66; bytes[2]=67;
      if(input.push(bytes)!==3) throw Error('first push failed');
      const first = new NativeBytes(2);
      if(stream.tryRead([first])!==2 || first[0]!==65 || first[1]!==66) throw Error('raw read failed');
      bytes[0]=68; bytes[1]=69; bytes[2]=70;
      if(input.push(bytes)!==3) throw Error('wrapped push failed');
      const wrapped = new NativeBytes(4);
      if(stream.tryRead([wrapped])!==4 || wrapped[0]!==67 || wrapped[3]!==70) throw Error('wrapped read failed');
      must(terminalAPI.terminalControls(stream).setMode({expected:must(display.snapshot()).selection,mode:'cooked'}));
      bytes[0]=65; bytes[1]=13; bytes[2]=10;
      if(must(terminalAPI.pushTerminalInput(display,input,bytes))!==3) throw Error('display push failed');
      const line = new NativeBytes(2);
      if(stream.tryRead([new NativeBytes(0),line])!==2 || line[0]!==65 || line[1]!==10) throw Error('cooked read failed');
      const lifetime = terminalAPI.captureTerminalProcessLifetime({process,terminals:[{identity:display.identity,inputs:[input]}]});
      lifetime.quiesce();
      attachment.dispose();
      display.close('disposed');
      JSON.stringify({observed});
    `,
      context,
    );
    expect(result).toBe('{"observed":0}');
  });

  test("a spawn request never hands private state to an inherited cgroup getter", async () => {
    const built = await Bun.build({
      entrypoints: [
        resolve(root, "proc/worker-client.ts"),
        resolve(root, "core/descriptors.ts"),
        resolve(root, "proc/owner/lane.ts"),
      ],
      target: "browser",
      format: "cjs",
    });
    expect(built.success).toBe(true);
    const context: Record<string, unknown> = {
      crypto,
      performance,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MessageChannel,
      MessagePort,
      EventTarget,
      Event,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
    };
    const modules: Record<string, string> = {};
    const names: Record<string, string> = {
      "worker-client.js": "processAPI",
      "descriptors.js": "descriptorAPI",
      "lane.js": "laneAPI",
    };
    for (const output of built.outputs) {
      const name = names[output.path.split("/").at(-1)!]!;
      modules[name] =
        `(function(){const module={exports:{}};${await output.text()};return module.exports;})()`;
    }
    // One realm, in bootstrap order: runtime modules load before guest code runs.
    const result: unknown = runInNewContext(
      `
      const processAPI = ${modules.processAPI};
      const descriptorAPI = ${modules.descriptorAPI};
      const laneAPI = ${modules.laneAPI};
      let observed = 0;
      const receivers = [];
      Object.defineProperty(Object.prototype, 'cgroup', {
        configurable: true,
        get() { observed++; receivers.push(this); return 'stolen'; },
      });
      if (({}).cgroup !== 'stolen' || observed !== 1) throw Error('missing positive canary');
      observed = 0;
      receivers.length = 0;
      const transport = processAPI.createWorkerProcessTransport({ capacity: 4 });
      const posted = [];
      const area = laneAPI.allocateOwnerRequestArea();
      const doorbell = new SharedArrayBuffer(4);
      const unavailable = () => { throw Error('unexpected descriptor transfer'); };
      const client = new processAPI.WorkerProcessClient({
        transport,
        descriptors: new descriptorAPI.DescriptorTable(),
        codec: { export: unavailable, import: unavailable, discard() {} },
        postMessage() {},
        processOwner: {
          ...area,
          doorbell,
          fault: new SharedArrayBuffer(4),
          attachments: { postMessage: (message) => posted.push(message) },
        },
      });
      // The owner request a spawn publishes; nothing serves it, so it is cancelled unanswered.
      const ticket = client.requestSpawn(client.pid, { executable: 'fixture', argv: [], env: {}, cwd: '/', job: -1, fds: [] });
      ticket.cancel();
      const length = new Int32Array(area.lane)[5];
      JSON.stringify({
        observed,
        rung: new Int32Array(doorbell)[0],
        attachments: posted.length,
        body: Array.from(new Uint8Array(area.body, 0, length)),
      });
    `,
      context,
    );
    const published = JSON.parse(result as string) as {
      observed: number;
      rung: number;
      attachments: number;
      body: number[];
    };
    expect(published).toMatchObject({ observed: 0, rung: 1, attachments: 0 });
    const decoded = decodeOwnerRequest(new Uint8Array(published.body));
    expect(decoded.executable).toBe("fixture");
    expect(Object.hasOwn(decoded, "cgroup")).toBe(false);
  });

  test("exact exec never exposes Descriptor or OpenDescription to a guest-replaced Array.prototype.sort", async () => {
    const built = await Bun.build({
      entrypoints: [resolve(root, "proc/worker-client.ts"), resolve(root, "core/descriptors.ts")],
      target: "browser",
      format: "cjs",
    });
    expect(built.success).toBe(true);
    const context: Record<string, unknown> = {
      crypto,
      performance,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MessageChannel,
      MessagePort,
      EventTarget,
      Event,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
    };
    const modules: Record<string, string> = {};
    const names: Record<string, string> = {
      "worker-client.js": "processAPI",
      "descriptors.js": "descriptorAPI",
    };
    for (const output of built.outputs) {
      const name = names[output.path.split("/").at(-1)!]!;
      modules[name] =
        `(function(){const module={exports:{}};${await output.text()};return module.exports;})()`;
    }
    const result: unknown = runInNewContext(
      `
      const processAPI = ${modules.processAPI};
      const descriptorAPI = ${modules.descriptorAPI};
      const nativeSort = Array.prototype.sort;
      let sortCalls = 0;
      let sawPrivate = false;
      Array.prototype.sort = function (compare) {
        sortCalls++;
        for (let i = 0; i < this.length; i++) {
          const item = this[i];
          if (item && typeof item === "object" && ("descriptor" in item || "description" in item)) {
            sawPrivate = true;
          }
        }
        return nativeSort.call(this, compare);
      };
      // Positive canary proving the observer fires on live Array.prototype.sort.
      [2, 1].sort((a, b) => a - b);
      if (sortCalls !== 1) throw Error("missing Array.prototype.sort canary");
      sortCalls = 0;

      const table = new descriptorAPI.DescriptorTable();
      const makeStream = (label) => ({
        kind: "terminal",
        label,
        read() { return 0; },
        write() { return 0; },
        readiness() { return { readable: true, writable: true, hangup: false }; },
      });
      const s0 = makeStream("stdin");
      const s4 = makeStream("ordinary");
      const s5 = makeStream("preopen");
      table.inherit(0, { resource: s0, description: new descriptorAPI.OpenDescription(s0), rightsBase: 7n, rightsInheriting: 0n });
      table.inherit(4, { resource: s4, description: new descriptorAPI.OpenDescription(s4), rightsBase: 7n, rightsInheriting: 0n });
      table.restore(5, { resource: s5, description: new descriptorAPI.OpenDescription(s5), rightsBase: 7n, rightsInheriting: 7n, preopen: "/" });
      const posted = [];
      const transport = processAPI.createWorkerProcessTransport({ capacity: 4, cwd: "/work" });
      const client = new processAPI.WorkerProcessClient({
        transport,
        descriptors: table,
        codec: {
          export(d) { return { kind: "plain", token: d.resource.label }; },
          import() { throw Error("unused"); },
          discard() {},
        },
        postMessage(message) { posted.push(message); },
        registerRevocation() { return () => {}; },
        prepareExec() { return {}; },
      });
      client.exec(client.pid, {
        executable: "/bin/next",
        argv: ["next"],
        env: {},
        cwd: "/work",
        fds: [],
        exactDescriptors: true,
      });
      const bindings = posted[0].transport.bindings.map((b) => b.fd);
      JSON.stringify({ sortCalls, sawPrivate, bindings });
    `,
      context,
    );
    expect(JSON.parse(result as string)).toEqual({
      sortCalls: 0,
      sawPrivate: false,
      bindings: [0, 3, 4],
    });
  });

  test("descriptor collision rollback and error aggregation ignore replaced Error, AggregateError, iterator, and Math.min", async () => {
    const built = await Bun.build({
      entrypoints: [resolve(root, "core/descriptors.ts")],
      target: "browser",
      format: "cjs",
    });
    expect(built.success).toBe(true);
    const bundled = `(function(){const module={exports:{}};${await built.outputs[0]!.text()};return module.exports;})()`;
    const result: unknown = runInNewContext(
      `
      const NativeError = Error;
      const NativeAggregateError = AggregateError;
      const define = Object.defineProperty;
      const api = ${bundled};
      let observed = 0;
      const replaced = () => {
        observed++;
        throw new NativeError("guest builtin reached");
      };
      define(globalThis, "Error", { __proto__: null, configurable: true, get: replaced });
      define(globalThis, "AggregateError", { __proto__: null, configurable: true, get: replaced });
      Array.prototype[Symbol.iterator] = replaced;
      Object.prototype[Symbol.iterator] = replaced;
      const keys = ["next", "done", "value"];
      for (let i = 0; i < keys.length; i++)
        define(Object.prototype, keys[i], { __proto__: null, configurable: true, get: replaced });
      Math.min = replaced;
      const probes = [
        () => globalThis.Error,
        () => globalThis.AggregateError,
        () => [][Symbol.iterator](),
        () => Math.min(1, 2),
      ];
      for (let i = 0; i < probes.length; i++) {
        try { probes[i](); } catch {}
      }
      if (observed !== 4) throw new NativeError("missing positive canary: " + observed);
      observed = 0;

      const rights = { rightsBase: 7n, rightsInheriting: 3n };
      const pipe = (onRelease) =>
        new api.OpenDescription(
          {
            kind: "pipe",
            read() { return 0; },
            write() { return 0; },
            readiness() { return { readable: false, writable: false, hangup: true }; },
          },
          onRelease,
        );
      const capture = (run) => {
        try { run(); } catch (error) { return error; }
        return undefined;
      };

      // 1. Plain #commit collision with poisoned Error getter.
      const table1 = new api.DescriptorTable();
      const incoming1 = pipe();
      const installed1 = pipe();
      table1.addAt(5, pipe(), rights);
      table1.setOnClose(() => {
        table1.setOnClose(undefined);
        table1.addAt(5, installed1, rights);
      });
      const err1 = capture(() =>
        table1.inherit(5, {
          description: incoming1,
          resource: incoming1.resource,
          rightsBase: rights.rightsBase,
          rightsInheriting: rights.rightsInheriting,
        }),
      );
      if (!(err1 instanceof NativeError) || err1.message !== "descriptor 5 is already open")
        throw new NativeError("plain collision error failed");
      if (incoming1.references !== 0 || installed1.references !== 1)
        throw new NativeError("plain collision leaked reference");
      table1.dispose();

      // 2. #commit collision where rollback drop also throws (with Error/AggregateError as throwing functions too).
      define(globalThis, "Error", { __proto__: null, configurable: true, writable: true, value: replaced });
      define(globalThis, "AggregateError", { __proto__: null, configurable: true, writable: true, value: replaced });
      const dropSentinel = { tag: "drop" };
      const table2 = new api.DescriptorTable();
      const incoming2 = pipe(() => { throw dropSentinel; });
      const installed2 = pipe();
      table2.addAt(5, pipe(), rights);
      table2.setOnClose(() => {
        table2.setOnClose(undefined);
        table2.addAt(5, installed2, rights);
      });
      const err2 = capture(() =>
        table2.restore(5, {
          description: incoming2,
          resource: incoming2.resource,
          rightsBase: rights.rightsBase,
          rightsInheriting: rights.rightsInheriting,
        }),
      );
      if (!(err2 instanceof NativeAggregateError) || err2.errors.length !== 2)
        throw new NativeError("collision aggregate failed");
      if (!(err2.errors[0] instanceof NativeError) || err2.errors[0].message !== "descriptor 5 is already open")
        throw new NativeError("collision cause lost");
      if (err2.errors[1] !== dropSentinel) throw new NativeError("collision drop error lost");
      if (incoming2.references !== 0 || installed2.references !== 1)
        throw new NativeError("collision rollback leaked reference");
      table2.dispose();

      // 3. #closeEntry (close & renumber) and #rollbackRetain with poisoned getters again.
      define(globalThis, "Error", { __proto__: null, configurable: true, get: replaced });
      define(globalThis, "AggregateError", { __proto__: null, configurable: true, get: replaced });
      const hookSentinel = { tag: "hook" };
      const releaseSentinel = { tag: "release" };
      const table3 = new api.DescriptorTable();
      const fd0 = table3.add(pipe(), rights);
      const fd1 = table3.add(pipe(() => { throw releaseSentinel; }), rights);
      table3.setOnClose(() => { throw hookSentinel; });
      const closeErr = capture(() => table3.close(fd1));
      if (!(closeErr instanceof NativeAggregateError) || closeErr.errors[0] !== hookSentinel || closeErr.errors[1] !== releaseSentinel)
        throw new NativeError("close aggregate failed");
      const renumberTarget = pipe(() => { throw releaseSentinel; });
      const fd2 = table3.add(renumberTarget, rights);
      const renumberErr = capture(() => table3.renumber(fd0, fd2));
      if (!(renumberErr instanceof NativeAggregateError) || renumberErr.errors[0] !== hookSentinel || renumberErr.errors[1] !== releaseSentinel)
        throw new NativeError("renumber aggregate failed");
      if (renumberTarget.references !== 0) throw new NativeError("renumber leaked target");

      const rollbackIncoming = pipe(() => { throw dropSentinel; });
      const rollbackErr = capture(() =>
        table3.inherit(fd2, {
          description: rollbackIncoming,
          resource: rollbackIncoming.resource,
          rightsBase: rights.rightsBase,
          rightsInheriting: rights.rightsInheriting,
        }),
      );
      if (!(rollbackErr instanceof NativeAggregateError) || rollbackErr.errors[0] !== hookSentinel || rollbackErr.errors[1] !== dropSentinel)
        throw new NativeError("rollback aggregate failed");
      if (rollbackIncoming.references !== 0) throw new NativeError("rollback leaked incoming");

      // 4. closeUnlisted and dispose aggregates.
      const keptFd = table3.add(pipe(), rights);
      const extraFd = table3.add(pipe(), rights);
      const unlistedErr = capture(() => table3.closeUnlisted([keptFd]));
      if (!(unlistedErr instanceof NativeAggregateError) || unlistedErr.errors.length !== 1 || unlistedErr.errors[0] !== hookSentinel)
        throw new NativeError("closeUnlisted aggregate failed");
      if (table3.get(extraFd) !== undefined || table3.get(keptFd) === undefined)
        throw new NativeError("closeUnlisted state mismatch");
      const disposeErr = capture(() => table3.dispose());
      if (!(disposeErr instanceof NativeAggregateError) || disposeErr.errors.length !== 1 || disposeErr.errors[0] !== hookSentinel)
        throw new NativeError("dispose aggregate failed");

      JSON.stringify({ observed });
    `,
      {},
    );
    expect(result).toBe('{"observed":0}');
  });

  test("capturing absent UUID allocation allows core imports but never uses a later replacement", async () => {
    const { captured, crypto: cryptoHost } = await isolatedIntrinsics();
    expect(typeof captured.arrayAppend).toBe("function");
    cryptoHost.randomUUID = () => "guest-uuid";
    expect(() => captured.cryptoRandomUUID()).toThrow(/undefined|function/);
  });

  test("guest-realm implementation does not hand private state to mutable builtins", async () => {
    const findings = await scanAuthorityProject(root, [fixture]);
    const production = findings.filter((finding) => finding.file !== fixture);
    expect(production).toEqual([]);
    const cases = findings.filter((finding) => finding.file === fixture);
    const rejected = new Set(Array.from(cases, (finding) => finding.scope));
    for (const name of [
      "liveAtomics",
      "liveConstructor",
      "liveGetter",
      "liveSubview",
      "privateMap",
      "inferredMap",
      "liveIteration",
      "privateArrayBinding",
      "privateParameterBinding",
      "privateCallbackBinding",
      "privateImportBinding",
      "liveSpread",
      "liveArrayMethod",
      "liveArrayFrom",
      "liveReflection",
      "liveApply",
      "liveCall",
      "liveBind",
      "liveProxy",
      "species",
      "iterator",
      "aliasedBuiltin",
      "aliasedConstructor",
      "privateFunctionReceiver",
      "renamedCaptureGetter",
      "livePrototypeCall",
      "inheritedDescriptor",
      "inheritedOptions",
      "inheritedPropertyMap",
      "inheritedProxyHandler",
      "liveIdentity",
      "liveMessage",
      "liveGlobalMessage",
      "liveSelfMessage",
      "liveTypedPortMessage",
      "liveWorkerConstructor",
      "liveQualifiedWorkerConstructor",
      "aliasedWorkerGlobal",
      "destructuredWorkerGlobal",
      "livePortCall",
      "livePortApply",
      "liveReflectWorker",
      "liveReflectApply",
      "liveQualifiedSelfMessage",
      "liveAnnotatedPortAlias",
      "liveAssertedPortAlias",
      "liveRepeatedGlobalQualifier",
      "liveQualifiedReflectApply",
      "liveCapturedFunctionBind",
      "typeAliasDoesNotShadow",
      "liveTerminalLifetimes",
      "liveTerminalInputs",
      "liveTerminalContexts",
      "liveObservationToken",
      "liveObservationIteration",
      "liveDescriptorEntrySort",
    ])
      expect(rejected.has(name), name).toBe(true);
    for (const name of [
      "captured",
      "indexed",
      "ordinaryPayload",
      "ordinaryArrayBinding",
      "runtimeMethod",
      "plainObjectSpread",
      "harmlessText",
      "ordinaryNamedCall",
      "renamedCaptured",
      "capturedDescriptor",
      "capturedPortMessage",
      "ownedTransportMessage",
      "destructuredOwnedTransport",
      "reassignedTransportAlias",
      "reassignedPortAlias",
      "localFunctionParameterBind",
      "indexedTerminalLifetimes",
    ])
      expect(rejected.has(name), name).toBe(false);
    for (const name of [
      "liveMessageAfterCatch",
      "liveMessageAfterFor",
      "liveMessageAfterForIn",
      "liveMessageAfterForOf",
      "liveMessageAfterSwitch",
      "liveMessageAfterLabel",
      "liveMessageOutsideParameter",
      "liveAfterNamedFunction",
      "liveMessageInsideClass",
    ]) {
      const expressions = cases
        .filter(
          (finding) =>
            finding.rule === "authority-global" &&
            (finding.scope === name || finding.scope.startsWith(name + ".")),
        )
        .map((finding) => finding.expression);
      expect(expressions, name).toEqual(["postMessage(0)"]);
    }
    expect(
      cases
        .filter((finding) => finding.scope.startsWith("liveAfterNamedClass"))
        .map((finding) => finding.expression),
    ).toEqual(['new Worker("./worker.js")']);
    expect(cases.some((finding) => finding.rule === "mutable-getter")).toBe(true);
    expect(cases.some((finding) => finding.rule === "private-iteration")).toBe(true);
    expect(cases.some((finding) => finding.rule === "species")).toBe(true);
    expect(cases.some((finding) => finding.rule === "native-conversion")).toBe(true);
    expect(cases.some((finding) => finding.rule === "authority-global")).toBe(true);
    expect(enforcedModules).toContain("proc/intrinsics.ts");
    for (const module of [
      "proc/terminal-lifetime.ts",
      "proc/observation.ts",
      "browser/terminal-lifetime.ts",
      "browser/terminal-session.ts",
      "browser/terminal-input.ts",
    ])
      expect(enforcedModules).toContain(module);
  }, 20_000);

  test("var loop bindings and qualified globals use their local value bindings", async () => {
    const entry = resolve(root, "browser/preview1-worker.ts");
    const source = await Bun.file(entry).text();
    const probe = `
function ownedAfterLoop(callbacks: readonly ((value: number) => void)[]) {
  for (var postMessage of callbacks) postMessage(1);
  postMessage?.(2);
}
function ownedQualifiedSender(globalThis: { self: { postMessage(value: number): void } }) {
  globalThis.self.postMessage(0);
}
`;
    expect(
      await scanAuthorityProject(root, [], false, (path) =>
        path === entry ? source + probe : undefined,
      ),
    ).toEqual([]);
  }, 20_000);

  test("the default guest transport scan catches a reverted VFS doorbell", async () => {
    const client = resolve(root, "vfs/transport/guest-client.ts");
    const source = await Bun.file(client).text();
    const reverted = source.replace("postPortMessage(this.port, 0)", "this.port.postMessage(0)");
    expect(reverted).not.toBe(source);
    const findings = await scanAuthorityProject(root, [], false, (path) =>
      path === client ? reverted : undefined,
    );
    expect(findings).toEqual([
      expect.objectContaining({
        file: "vfs/transport/guest-client.ts",
        scope: "VfsGuestClient.ringDoorbell",
        rule: "authority-global",
        expression: "this.port.postMessage(0)",
      }),
    ]);
  }, 20_000);

  test("the Preview 1 entry and guest memory helper receive the transport scan", async () => {
    const files = ["browser/preview1-worker.ts", "core/memory-views.ts"];
    const sources = await Promise.all(
      files.map(async (path) => {
        const file = resolve(root, path);
        return [file, (await Bun.file(file).text()) + "\nglobalThis.postMessage(908);\n"] as const;
      }),
    );
    const overlays = new Map(sources);
    const findings = await scanAuthorityProject(root, [], false, (path) => overlays.get(path));
    expect(findings).toHaveLength(files.length);
    for (const file of files)
      expect(findings).toContainEqual(
        expect.objectContaining({ file, expression: "globalThis.postMessage(908)" }),
      );

    const audit = await scanAuthorityProject(root, [], true, (path) => overlays.get(path));
    expect(audit.filter((finding) => finding.file === "core/memory-views.ts")).toEqual([
      expect.objectContaining({ expression: "globalThis.postMessage(908)" }),
    ]);
  }, 20_000);

  test("only runtime module edges reach the page launcher", async () => {
    const entry = resolve(root, "browser/worker.ts");
    const source = await Bun.file(entry).text();
    const withEdge = (edge: string) => (path: string) =>
      path === entry ? source + "\n" + edge + "\n" : undefined;
    const types = [
      'import type { WorkerSource as DefaultSource } from "./worker/source.js";',
      'import { type WorkerSource as InlineSource } from "./worker/source.js";',
      'export type { WorkerSource } from "./worker/source.js";',
      'export { type WorkerSource as InlineExport } from "./worker/source.js";',
    ].join("\n");
    expect(await scanAuthorityProject(root, [], false, withEdge(types))).toEqual([]);

    const dynamic = await scanAuthorityProject(
      root,
      [],
      false,
      withEdge("void import(`./worker/source.js`);"),
    );
    expect(dynamic).toContainEqual(
      expect.objectContaining({ file: "browser/worker/source.ts", rule: "authority-global" }),
    );
  }, 20_000);

  test("exceptions explain a precise payload boundary, not a whole implementation", () => {
    expect(enforcedModules).toContain("core/descriptors.ts");
    expect(enforcedModules).toContain("browser/runtime-terminals.ts");
    expect(enforcedModules).toContain("proc/worker-pipes.ts");
    for (const entry of payloadExceptions) {
      expect(enforcedModules).toContain(entry.file);
      expect(entry.scope).not.toBe("<module>");
      expect(entry.expression.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(30);
    }
  });
});

function unlistedConstructor(buffer: SharedArrayBuffer): Int32Array {
  return new UnlistedView(buffer);
}

test("similarly named unlisted modules are neither captured imports nor trusted implementations", async () => {
  expect(unlistedConstructor(new SharedArrayBuffer(4))).toBeInstanceOf(Int32Array);
  const unlisted = "tests/fixtures/intrinsics.ts";
  const findings = await scanAuthorityProject(root, [
    unlisted,
    "tests/intrinsics-boundary.test.ts",
  ]);
  expect(
    findings.some((finding) => finding.file === unlisted && finding.scope === "unlistedGetter"),
  ).toBe(true);
  expect(
    findings.some(
      (finding) => finding.scope === "unlistedConstructor" && finding.rule === "mutable-builtin",
    ),
  ).toBe(true);
}, 20_000);

test("page-side process validation accepts cross-realm shared signal words and wakes while rejecting non-shared buffers", () => {
  const foreignSab = runInNewContext("new SharedArrayBuffer(4)") as SharedArrayBuffer;
  const foreignInt32 = runInNewContext("new Int32Array(new SharedArrayBuffer(4))") as Int32Array;
  const foreignWake = runInNewContext("new Int32Array(new SharedArrayBuffer(4))") as Int32Array;
  const foreignCleanupWake = runInNewContext(
    "new Int32Array(new SharedArrayBuffer(4))",
  ) as Int32Array;
  const foreignUnshared = runInNewContext("new Int32Array(new ArrayBuffer(4))") as Int32Array;
  const foreignUint8 = runInNewContext(
    "new Uint8Array(new SharedArrayBuffer(4))",
  ) as unknown as Int32Array;

  const registry = new ExecutableRegistry(async () => undefined);
  const supervisor = new ProcessSupervisor({
    registry,
    launch() {
      throw new Error("unused");
    },
  });
  try {
    const pid = supervisor.createRoot({
      interrupt: foreignSab,
      requestedSignal: foreignInt32,
    });
    const record = supervisor.get(pid)!;
    expect(record).toBeDefined();
    const stopJobWake = supervisor.registerJobWake(pid, record.job, foreignWake);
    const stopCleanupWake = supervisor.registerJobCleanupWake(pid, record.job, foreignCleanupWake);
    stopJobWake();
    stopCleanupWake();

    expect(() => supervisor.createRoot({ interrupt: foreignUnshared })).toThrow(TypeError);
    expect(() => supervisor.registerJobWake(pid, record.job, foreignUnshared)).toThrow(TypeError);
    expect(() => supervisor.registerJobWake(pid, record.job, foreignUint8)).toThrow(TypeError);
  } finally {
    supervisor.dispose();
  }
});
