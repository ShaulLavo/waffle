import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("rejected construction cannot disable the active bounded platform or its admission", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {declareSharedMemoryPlatform,bytes,pages} from ${url("../memory/index.ts")};
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(3*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({sharedMemory:platform});
    const plan={pid:2,executable:"large",guest:{kind:"declared",memories:[{kind:"private",origin:"defined",maximumPages:pages(65536)}]},group:"none",connection:true,controls:true};
    try {
      assert.equal(runtime.sharedMemory.check(plan).kind,"refused");
      assert.throws(()=>createRuntime({sharedMemory:declareSharedMemoryPlatform({kind:"unbounded"})}),/live page runtime/);
      assert.deepEqual(runtime.sharedMemory.snapshot().platform,platform);
      assert.equal(runtime.sharedMemory.check(plan).kind,"refused");
    } finally {await runtime.dispose()}
    assert.throws(()=>createRuntime({sharedMemory:declareSharedMemoryPlatform({kind:"unbounded"}),hostIdentity:{uid:-1}}));
    assert.deepEqual(runtime.sharedMemory.snapshot().platform,platform);
  `;
  const result = spawnSync(process.execPath, ["--eval", source], {
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

function runScript(source: string) {
  const result = spawnSync(process.execPath, ["--eval", source], {
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

test("a failed filesystem stop keeps the runtime's charges and the page guard", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {declareSharedMemoryPlatform,bytes} from ${url("../memory/index.ts")};
    import {SharedFilesystem} from ${url("../browser/shared-fs.ts")};
    // A stop that fails before the Workers are terminated, as a throw in teardown would.
    SharedFilesystem.prototype.dispose=async function(){throw new Error("filesystem stop failed")};
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(3*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({sharedMemory:platform});
    await runtime.filesystem.ready();
    await assert.rejects(runtime.dispose(),/filesystem stop failed/);
    const lanes=runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root");
    assert.ok(lanes.length>0);
    assert.ok(lanes.every((holder)=>holder.state==="live"));
    assert.throws(()=>createRuntime({sharedMemory:platform}),/live page runtime/);
    // The kernel Worker this page could not stop keeps the process alive.
    process.exit(0);
  `);
});

for (const persistent of [false, true]) {
  const outcome = persistent ? "retains the page" : "releases the page after retry";
  test(`a failed process-owner stop still fences and stops other processes and ${outcome}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {createWorkerProcessTransport,workerProcessState} from ${url("../proc/worker-client.ts")};
    import {readOutcome} from ${url("../proc/outcome.ts")};
    import {BrowserProcessBroker} from ${url("../browser/process-broker.ts")};
    const failure=new Error("process owner terminate failed");
    const events=[];
    const diagnostics=[];
    let attempts=0;
    let worker;
    const runtime=createRuntime({
      processHost:(options)=>new BrowserProcessBroker({...options,onError:(error)=>diagnostics.push(error)}),
      workers:{processOwner:()=>{
        worker=new Worker(new URL(${url("../browser/process-owner-worker.ts")}));
        worker.terminate=()=>{
          attempts++;
          if(attempts===1||${persistent})throw failure;
          Worker.prototype.terminate.call(worker);
        };
        return worker;
      }},
    });
    try {
      await runtime.filesystem.ready();
      const service=await runtime.processes();
      const root=createWorkerProcessTransport({identity:runtime.identities.buffer});
      root.data={filesystem:runtime.filesystem.createIdentity()};
      await service.adoptRuntimeRoot(root,{
        memory:[],
        revoke(){events.push("revoke")},
        quiesce(){events.push("fence")},
        stop(){events.push("stop")},
      });
      service.processOwner(root.pid);
      const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root");
      const before=lanes();
      assert.ok(before.length>0);
      const disposal=runtime.dispose();
      const reported=await disposal.catch((error)=>error);
      const retained=JSON.stringify(lanes())===JSON.stringify(before);
      let successorRefused=false;
      try {
        await createRuntime().dispose();
      } catch (error) {
        successorRefused=/live page runtime/.test(error.message);
      }
      assert.deepEqual({
        events,
        attempts,
        signal:readOutcome(workerProcessState(root).signals.outcome)?.code,
        diagnosed:diagnostics.includes(failure),
        rejected:reported?.errors?.includes(failure)??false,
        retained,
        successorRefused,
      },{
        events:["revoke","fence","stop"],attempts:2,signal:9,diagnosed:true,
        rejected:${persistent},retained:${persistent},successorRefused:${persistent},
      });
      assert.equal(reported===undefined,!${persistent});
      assert.equal(runtime.dispose(),disposal);
    } finally {
      if(worker) Worker.prototype.terminate.call(worker);
    }
    process.exit(0);
  `);
  });
}

test("a startup observer that throws after the filesystem Worker exists stops that Worker", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    let terminated=0;
    const Native=globalThis.Worker;
    globalThis.Worker=class extends Native{terminate(){terminated++;return super.terminate()}};
    const {createRuntime}=await import(${url("../runtime.ts")});
    const observer=(stage)=>{if(stage==="opening")throw new Error("observer failed")};
    assert.throws(()=>createRuntime({onStartupStage:observer}),/observer failed/);
    assert.equal(terminated,1);
    const runtime=createRuntime();
    await runtime.dispose();
  `);
});

test("an adopted root's control buffers stay charged while its embedder still holds them", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../index.ts")};
    import {createWorkerProcessTransport} from ${url("../proc/worker-client.ts")};
    const runtime=createRuntime({workers:{fs:new URL(${url("../browser/fs-worker.ts")})},filesystem:{storage:"memory"}});
    const service=await runtime.processes();
    const transport=createWorkerProcessTransport({pid:runtime.identities.pid(),job:runtime.identities.job(),identity:runtime.identities.buffer});
    const identity=runtime.filesystem.createIdentity();
    transport.data={filesystem:identity};
    await service.adoptRuntimeRoot(transport,{memory:[],output:()=>{}});
    const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
    const values=Reflect.get(ledger,"values");
    const holders=Reflect.get(ledger,"holders");
    const held={
      directory:transport.directory,
      identities:runtime.identities.buffer,
      allocator:identity.allocator,
      revocation:identity.revocations[0],
      ownerStates:identity.ownerStates,
      lane:identity.sab,
    };
    const charged=()=>Object.entries(held).filter(([,buffer])=>{
      const holder=values.get(buffer);
      return holder!==undefined&&holders.get(holder.id)===holder;
    }).map(([name])=>name);
    const before=charged();
    assert.ok(before.length>=4,"most of the embedder's buffers are ledger charged: "+before);
    await runtime.dispose();
    // No finalization ran: the embedder still reaches every one of them.
    assert.deepEqual(charged(),before);
    assert.ok(Object.values(held).every((buffer)=>buffer.byteLength>0));
  `);
});

test("a startup whose Worker cannot be stopped keeps the runtime's charges and the page guard", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const Native=globalThis.Worker;
    globalThis.Worker=class extends Native{terminate(){throw new Error("terminate failed")}};
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {declareSharedMemoryPlatform,bytes}=await import(${url("../memory/index.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(3*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const observer=(stage)=>{if(stage==="opening")throw new Error("observer failed")};
    let failure;
    try {createRuntime({sharedMemory:platform,onStartupStage:observer})} catch (error) {failure=error}
    assert.throws(()=>createRuntime({sharedMemory:platform}),/live page runtime/);
    assert.deepEqual(failure.errors.map((each)=>each.message),["observer failed","terminate failed"]);
    const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
    const lanes=Array.from(Reflect.get(ledger,"holders").values()).filter((holder)=>holder.label==="filesystem-root");
    assert.ok(lanes.length>0);
    assert.ok(lanes.every((holder)=>holder.state==="live"));
    // The kernel Worker this page could not stop keeps the process alive.
    process.exit(0);
  `);
});

for (const failures of [1, Infinity])
  test(`an OPFS Worker whose ${failures === 1 ? "first stop" : "every stop"} throws is stopped before the runtime lets go`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
      import assert from "node:assert/strict";
      let attempts=0;
      const terminated=[];
      const Native=globalThis.Worker;
      globalThis.Worker=class extends Native{
        constructor(source,options){super(source,options);this.waffleName=options?.name}
        terminate(){
          terminated.push(this.waffleName);
          if(this.waffleName==="waffle-opfs-io"&&attempts++<${failures === 1 ? 1 : "Infinity"})throw new Error("terminate failed");
          return super.terminate();
        }
      };
      const {createRuntime}=await import(${url("../runtime.ts")});
      const {declareSharedMemoryPlatform,bytes}=await import(${url("../memory/index.ts")});
      const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(3*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
      // Bun has no OPFS: startup fails after the kernel retired the OPFS Worker.
      const runtime=createRuntime({sharedMemory:platform,filesystem:{storage:"opfs"}});
      // The kernel holds its startup failure until the page confirms the stop it asked for, so
      // ready settles only once disposal retried that stop, or gave up waiting on the kernel.
      // A ready that never settles fails this script on its timeout.
      const ready=runtime.filesystem.ready().then(()=>"ready",()=>"rejected");
      await runtime.dispose().catch(()=>{});
      assert.equal(await ready,"rejected");
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const lanes=Array.from(Reflect.get(ledger,"holders").values()).filter((holder)=>holder.label==="filesystem-root");
      if (${failures === 1}) {
        // The stop was retried, and only then were the lanes and the page returned.
        assert.equal(attempts,2);
        assert.deepEqual(lanes,[]);
        createRuntime().dispose();
        process.exit(0);
      }
      assert.ok(attempts>=2);
      // The kernel keeps the workspace lock while the I/O Worker may still hold its handles.
      assert.ok(!terminated.includes("waffle-fs"));
      assert.ok(lanes.length>0);
      assert.ok(lanes.every((holder)=>holder.state==="live"));
      assert.throws(()=>createRuntime({sharedMemory:platform}),/live page runtime/);
      process.exit(0);
    `);
  });
