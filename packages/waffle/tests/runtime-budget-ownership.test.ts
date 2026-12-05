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

for (const { stopFailures, fenceFails } of [
  { stopFailures: 1, fenceFails: false },
  { stopFailures: 4, fenceFails: false },
  { stopFailures: 1, fenceFails: true },
  { stopFailures: 3, fenceFails: true },
]) {
  const fence = fenceFails ? "a rejected controller fence" : "a working controller fence";
  test(`runtime retries ${stopFailures} failed owner stops with ${fence}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {createWorkerProcessTransport,workerProcessState} from ${url("../proc/worker-client.ts")};
    import {readOutcome} from ${url("../proc/outcome.ts")};
    import {BrowserProcessBroker} from ${url("../browser/process-broker.ts")};
    const failures=Array.from({length:${stopFailures}},(_,index)=>new Error("owner stop "+(index+1)));
    const fenceFailure=new Error("controller fence failed");
    const events=[];
    const diagnostics=[];
    let attempts=0;
    let worker;
    let authority;
    const runtime=createRuntime({
      processHost:(options)=>new BrowserProcessBroker({...options,onError:(error)=>diagnostics.push(error)}),
      workers:{processOwner:()=>{
        worker=new Worker(new URL(${url("../browser/process-owner-worker.ts")}));
        const post=worker.postMessage.bind(worker);
        worker.postMessage=(message,transfer)=>{
          if(message?.type==="kernel")authority=message.lane;
          return post(message,transfer);
        };
        worker.terminate=()=>{
          attempts++;
          if(attempts<=failures.length)throw failures[attempts-1];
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
        quiesce(){events.push("fence");if(${fenceFails})throw fenceFailure},
        stop(){events.push("stop")},
      });
      service.processOwner(root.pid);
      const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root");
      const before=lanes();
      assert.ok(before.length>0);
      runtime.onDispose(()=>events.push("hook"));
      let disposal=runtime.dispose();
      assert.equal(runtime.dispose(),disposal);
      await disposal.catch(()=>{});
      assert.equal(attempts,2);
      for (;;) {
        const reported=await disposal.catch((error)=>error);
        assert.equal(readOutcome(workerProcessState(root).signals.outcome)?.code,9);
        if (${fenceFails}) {
          assert.equal(reported,fenceFailure);
        } else if (attempts<=failures.length) {
          assert.ok(reported?.errors?.includes(failures[attempts-1]));
        } else {
          assert.equal(reported,undefined);
        }
        if (attempts>failures.length) break;
        assert.deepEqual(lanes(),before);
        assert.throws(()=>createRuntime(),/live page runtime/);
        const completedAttempts=attempts;
        const retry=runtime.dispose();
        assert.notEqual(retry,disposal);
        assert.equal(runtime.dispose(),retry);
        disposal=retry;
        await disposal.catch(()=>{});
        assert.equal(attempts,completedAttempts+1);
      }
      assert.equal(attempts,failures.length+1);
      for(const failure of failures) assert.ok(diagnostics.includes(failure));
      if (${fenceFails}) {
        assert.deepEqual(events,["revoke","fence"]);
        // The owner's proven stop and the kernel's fence free its authority lane; every other
        // lane stays charged with the page guard.
        const values=Reflect.get(globalThis[Symbol.for("waffle.shared-memory.ledger")],"values");
        assert.equal(values.get(authority)?.state,"awaiting-collection");
        assert.deepEqual(lanes(),before.slice(1));
        assert.throws(()=>createRuntime(),/live page runtime/);
      } else {
        assert.deepEqual(events,["revoke","fence","stop","hook"]);
        assert.ok(lanes().length<before.length);
        assert.ok(lanes().every((holder)=>holder.state==="awaiting-collection"));
        await createRuntime().dispose();
      }
      assert.equal(runtime.dispose(),disposal);
    } finally {
      if(worker) Worker.prototype.terminate.call(worker);
    }
    process.exit(0);
  `);
  });
}

for (const [kind, ending] of [
  ["adopted", "fault"],
  ["adopted", "disposal"],
  ["command", "fault"],
  ["command", "disposal"],
] as const) {
  test(`the owner keeps its ${kind} root backing charged through failed ${ending}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {BrowserProcessBroker} from ${url("../browser/process-broker.ts")};
    import {declareSharedMemoryPlatform,bytes} from ${url("../memory/index.ts")};
    import {allocateSharedControl} from ${url("../memory/control.ts")};
    import {createWorkerProcessTransport} from ${url("../proc/worker-client.ts")};
    import {commandTransferBytes} from ${url("../proc/command-transfer.ts")};
    import {collectGarbage} from ${url("./collect-garbage.ts")};
    const worker=new Worker(new URL(${url("./fixtures/owner-probe-worker.ts")}));
    const {port1,port2}=new MessageChannel();
    const mapped=Promise.withResolvers();
    const accessed=Promise.withResolvers();
    port1.onmessage=({data})=>{
      if(data==="mapped")mapped.resolve();
      else accessed.resolve(data);
    };
    worker.postMessage({type:"observe-registration",port:port2},[port2]);
    let attempts=0;
    worker.terminate=()=>{
      if(++attempts<=2)throw new Error("owner still running");
      Worker.prototype.terminate.call(worker);
    };
    let broker;
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({
      sharedMemory:platform,
      processHost:(options)=>(broker=new BrowserProcessBroker({...options,onError(){}})),
      workers:{processOwner:()=>worker},
    });
    try {
      await runtime.filesystem.ready();
      const service=await runtime.processes();
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const values=Reflect.get(ledger,"values");
      const holders=Reflect.get(ledger,"holders");
      async function register() {
        const root=createWorkerProcessTransport({identity:runtime.identities.buffer});
        const filesystem=runtime.filesystem.createIdentity();
        root.data={filesystem};
        const backing={directory:root.directory};
        if ("${kind}"==="command") {
          root.commandTransfer=allocateSharedControl(commandTransferBytes(root.directory));
          await broker.ready();
          await broker.adoptCommandRoot(root,{memory:[],filesystem,stop(){}},"byte-backed");
          // This request starts the command owner without launching another image.
          await assert.rejects(broker.commandSpawn(root,{}));
          backing.transfer=root.commandTransfer;
        } else {
          await service.adoptRuntimeRoot(root,{memory:[]});
          backing.lane=service.processOwner(root.pid).lane;
        }
        backing.registry=root.data.pipeRegistry.buffer;
        return Object.entries(backing).map(([name,buffer])=>({
          name,id:values.get(buffer).id,charge:values.get(buffer).chargedBytes,length:buffer.byteLength,
        }));
      }
      const backing=await register();
      await mapped.promise;
      if ("${ending}"==="fault") {
        port1.postMessage("fault");
        await broker.processFaultSettled();
      } else {
        await assert.rejects(runtime.dispose(),(error)=>error.errors.some((cause)=>cause.message==="owner still running"));
      }
      assert.equal(attempts,2);
      await collectGarbage();
      port1.postMessage("read");
      const access=await accessed.promise;
      for (const {name,id,charge,length} of backing) {
        assert.equal(access[name],name==="lane"?42:length,name+" still mapped by the owner");
        assert.equal(holders.get(id)?.chargedBytes,charge,name+" stays charged");
      }
      assert.throws(()=>createRuntime(),/live page runtime/);

      await runtime.dispose();
      assert.equal(attempts,3);
      const collected=()=>backing.every(({id})=>!holders.has(id));
      assert.ok(await collectGarbage(collected),backing.filter(({id})=>holders.has(id)).map(({name})=>name).join(", "));
      await createRuntime().dispose();
    } finally {
      port1.close();
      Worker.prototype.terminate.call(worker);
      await runtime.dispose().catch(()=>{});
    }
    `);
  }, 30_000);
}

for (const [source, ending] of [
  ["command", "fault"],
  ["command", "disposal"],
  ["page image", "fault"],
  ["page image", "disposal"],
] as const) {
  test(`an accepted ${source} spawn keeps its request area charged through failed ${ending}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {BrowserProcessBroker} from ${url("../browser/process-broker.ts")};
    import {declareSharedMemoryPlatform,bytes} from ${url("../memory/index.ts")};
    import {createWorkerProcessTransport} from ${url("../proc/worker-client.ts")};
    import {OwnerRequestLane} from ${url("../proc/owner/lane.ts")};
    import {encodeOwnerRequest} from ${url("../proc/owner/request-codec.ts")};
    import {collectGarbage} from ${url("./collect-garbage.ts")};
    import {wasiCat} from ${url("./fixtures/wasi-cat.ts")};
    import {defineProgramPackage,installPrograms} from ${url("../programs/index.ts")};
    const worker=new Worker(new URL(${url("./fixtures/owner-probe-worker.ts")}));
    const {port1,port2}=new MessageChannel();
    const prepared=Promise.withResolvers();
    const accessed=Promise.withResolvers();
    port1.onmessage=({data})=>{
      if(data==="prepared")prepared.resolve();
      else accessed.resolve(data);
    };
    worker.postMessage({type:"observe-spawn",port:port2},[port2]);
    let attempts=0;
    worker.terminate=()=>{
      if(++attempts<=2)throw new Error("owner still running");
      Worker.prototype.terminate.call(worker);
    };
    // No control message carries a spawn: the request travels only in the image's own area.
    const nativeSend=worker.postMessage.bind(worker);
    worker.postMessage=(message, options)=>{
      assert.notEqual(message.type,"spawn","a spawn crossed the owner's channel");
      return nativeSend(message,options);
    };
    let broker;
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({
      sharedMemory:platform,
      processHost:(options)=>(broker=new BrowserProcessBroker({...options,onError(){}})),
      workers:{processOwner:()=>worker},
    });
    const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
    const values=Reflect.get(ledger,"values");
    const holders=Reflect.get(ledger,"holders");
    function charge(buffer) {
      const {id,chargedBytes}=values.get(buffer);
      return {id,chargedBytes,length:buffer.byteLength};
    }
    /** The claimed image's request area, as the page charged it. */
    function claimedArea() {
      const host=Reflect.get(Reflect.get(broker,"owners"),"host");
      const lanes=Array.from(Reflect.get(host,"lanes").values());
      const claimed=lanes.find((lane)=>Number(Atomics.load(new BigInt64Array(lane.area.lane,0,1),0)&0xffn)===2);
      assert.ok(claimed,"the accepted request's lane");
      return {lane:charge(claimed.area.lane),body:charge(claimed.area.body)};
    }
    async function publishFromPageImage(service) {
      const root=createWorkerProcessTransport({identity:runtime.identities.buffer});
      root.data={filesystem:runtime.filesystem.createIdentity()};
      await service.adoptRuntimeRoot(root,{memory:[]});
      const owner=service.processOwner(root.pid);
      new OwnerRequestLane({lane:owner.lane,body:owner.body},owner.doorbell).publish(encodeOwnerRequest({
        executable:"/bin/cat",argv:[],env:{},cwd:"/",job:-1,fds:[],bindings:[],resources:[],launchData:false,
      }));
    }
    try {
      await runtime.filesystem.ready();
      await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/bin/cat",source:async()=>wasiCat()}]})]);
      const service=await runtime.processes();
      const command="${source}"==="command"
        ? runtime.run("/bin/cat",[],{stdin:new Uint8Array([42])}).catch((error)=>error)
        : undefined;
      if(!command)await publishFromPageImage(service);
      await prepared.promise;
      const area=claimedArea();
      if ("${ending}"==="fault") {
        port1.postMessage("fault");
        await broker.processFaultSettled();
      } else {
        await assert.rejects(runtime.dispose());
      }
      await command;
      assert.equal(attempts,2);
      await collectGarbage();
      port1.postMessage("read");
      const access=await accessed.promise;
      for (const [name,{id,chargedBytes,length}] of Object.entries(area)) {
        assert.equal(access[name],length,name+" still mapped by the owner");
        assert.equal(holders.get(id)?.chargedBytes,chargedBytes,name+" stays charged");
      }
      // The body region is charged at its maximum, whatever it has grown to.
      assert.equal(area.body.chargedBytes,131072);
      port1.postMessage("release");
      await runtime.dispose();
      assert.equal(attempts,3);
      assert.ok(await collectGarbage(()=>Object.values(area).every(({id})=>!holders.has(id))));
    } finally {
      port1.close();
      Worker.prototype.terminate.call(worker);
      await runtime.dispose().catch(()=>{});
    }
    `);
  }, 30_000);
}

test("a launched child's pipe ring and receipt-bound lifetime are charged on the page", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {declareSharedMemoryPlatform,bytes} from ${url("../memory/index.ts")};
    import {defineProgramPackage,installPrograms} from ${url("../programs/index.ts")};
    import {wasiCat} from ${url("./fixtures/wasi-cat.ts")};
    const worker=new Worker(new URL(${url("../browser/process-owner-worker.ts")}));
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(8*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({workers:{processOwner:()=>worker},sharedMemory:platform});
    const values=Reflect.get(globalThis[Symbol.for("waffle.shared-memory.ledger")],"values");
    function chargeIds(ring,cell) {
      return [values.get(ring)?.id,values.get(cell)?.id];
    }
    let forwarded;
    try {
      await runtime.filesystem.ready();
      const cat=defineProgramPackage({name:"cat",programs:[{path:"/bin/cat",source:async()=>wasiCat()}]});
      await installPrograms(runtime,[cat],{launcher:(context,service)=>{
        const {endpoint}=service.transportFor(context.pid).resources[0];
        forwarded=chargeIds(endpoint.buffer,endpoint.lifetime);
        return service.launchWorker(context,{
          worker:new URL(${url("../browser/preview1-worker.ts")}),
          request:{module:context.module,args:context.request.argv,env:context.request.env},
        });
      }});
      await runtime.filesystem.writeFile("/probe","hello");
      const command=await runtime.run("/bin/cat",["/probe"],{stdin:new Uint8Array([42])});
      assert.equal(command.exit.status,0);
      // The ring is the command root's pipe; the page allocated the lifetime at receipt.
      assert.equal(forwarded.length,2);
      assert.ok(forwarded.every(Number.isSafeInteger));
    } finally {
      await runtime.dispose();
    }
  `);
}, 30_000);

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

test("an exit-watch post that throws before the filesystem client exists stops the Worker and keeps that error", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    let terminated=0;
    let refuse=true;
    const Native=globalThis.Worker;
    globalThis.Worker=class extends Native{
      postMessage(message,transfer){
        if(refuse&&message?.type==="holdExitLock"){refuse=false;throw new Error("exit lock post failed")}
        return super.postMessage(message,transfer);
      }
      terminate(){terminated++;return super.terminate()}
    };
    // Bun has no Web Locks; the page watches its kernel's exit only where they exist.
    Object.defineProperty(navigator,"locks",{configurable:true,value:{request:()=>new Promise(()=>{}),query:async()=>({held:[],pending:[]})}});
    const {createRuntime}=await import(${url("../runtime.ts")});
    assert.throws(()=>createRuntime(),(error)=>error.message==="exit lock post failed");
    delete navigator.locks;
    assert.equal(terminated,1);
    // The Worker stopped, so the page and its charges were released.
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

test("repeated runtime.run commands return their filesystem lanes with finalization withheld", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    // The page ledger, installed first, never receives a finalization callback.
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {createRuntime}=await import(${url("../runtime.ts")});
    const runtime=createRuntime({sharedMemory:platform});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root").length;
    assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    const settled=lanes();
    // Each run's command root and its child each had a lane of their own.
    for (let cycle=0;cycle<6;cycle++) await runtime.run("/usr/bin/cat",["/hello"]);
    assert.equal(lanes(),settled);
    await runtime.dispose();
  `);
});

/**
 * Every way the process service, or a record that names a process directory, leaves the
 * runtime. Each one latches before the hand-out, and the command roots' buffers then stay
 * charged until their receipts.
 */
const handOuts = {
  // runtime.run reaches the process layer only through the private command-owner channel.
  none: { runtime: "", setup: "", install: "", program: "" },
  processes: { runtime: "", setup: "await runtime.processes();", install: "", program: "" },
  registerAdapter: {
    runtime: "",
    setup: `runtime.registerAdapter("embedder",()=>{throw new Error("unused")});`,
    install: "",
    program: "",
  },
  registerHostAdapter: {
    runtime: "",
    setup: `runtime.registerHostAdapter("embedder",()=>{throw new Error("unused")});`,
    install: "",
    program: "",
  },
  installProgramsLauncher: { runtime: "", setup: "", install: ",{launcher}", program: "" },
  // A getter that names the custom launcher only on its first read.
  installProgramsLauncherGetter: {
    runtime: "",
    setup: "",
    install: ",{get launcher(){return launcherReads++<1?launcher:undefined}}",
    program: "",
  },
  programLaunchHook: {
    runtime: "",
    setup: "",
    install: "",
    program: ",launch:(context,service,fallback)=>fallback(context,service)",
  },
  processHost: {
    runtime: "processHost:(options)=>new BrowserProcessBroker(options),",
    setup: "",
    install: "",
    program: "",
  },
  // Embedder Workers that record what the runtime posts them, then run the stock script.
  preview1Worker: {
    runtime: `workers:{preview1:()=>new Worker(preview1Url,{type:"module"})},`,
    setup: "",
    install: "",
    program: "",
  },
  processOwnerWorker: {
    runtime: `workers:{processOwner:()=>new Worker(ownerUrl,{type:"module"})},`,
    setup: "",
    install: "",
    program: "",
  },
} as const;

/** Script prelude: a page ledger without finalization, a runtime, and an installed cat. */
function commandRootScript(handOut: keyof typeof handOuts, body: string): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const { runtime, setup, install, program } = handOuts[handOut];
  return `
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const {BrowserProcessBroker}=await import(${url("../browser/process-broker.ts")});
    const preview1Url=new URL(${url("../browser/preview1-worker.ts")});
    const ownerUrl=new URL(${url("../browser/process-owner-worker.ts")});
    const runtime=createRuntime({${runtime}sharedMemory:platform});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    // An embedder's own launcher receives the process service with each launch.
    const launcher=(context,processes)=>processes.launchWorker(context,{
      worker:${url("../browser/preview1-worker.ts")},
      request:{module:context.module,args:context.request.argv,env:context.request.env,interruptible:context.interruptible},
    });
    let launcherReads=0;
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()${program}}]})]${install});
    await runtime.filesystem.writeFile("/hello","hello");
    ${setup}
    // Each root's process directory is the run's one control buffer over a megabyte, beside
    // the root's pipe registry.
    const directories=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="pipe-registry"||(holder.label==="control"&&Number(holder.declaredBytes)>1024**2)).length;
    const broker=(await commandOwners.get(runtime)()).broker;
    const owner=Reflect.get(Reflect.get(broker,"owners"),"host");
    const handedOut=()=>!Reflect.get(broker,"options").processesPrivate?.();
    // The owner's root-retired reply and every image's stop arrive in turns of their own.
    const settled=async()=>{
      while (Reflect.get(owner,"releasing").size||Reflect.get(owner,"guestLanes").size) await new Promise((resolve)=>setTimeout(resolve,5));
      await runtime.filesystem.drain();
      for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
    };
    ${body}
    await runtime.dispose();
  `;
}

for (const handOut of Object.keys(handOuts) as (keyof typeof handOuts)[])
  test(`repeated runtime.run commands ${handOut === "none" ? "return" : "keep"} their roots' process directories ${handOut === "none" ? "with finalization withheld" : `once ${handOut} handed out the process service`}`, () => {
    runScript(
      commandRootScript(
        handOut,
        `
        const before=directories();
        for (let cycle=0;cycle<4;cycle++) {
          assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
          await settled();
        }
        assert.equal(handedOut(),${handOut !== "none"});
        assert.equal(directories(),before+${handOut === "none" ? 0 : 8});
      `,
      ),
    );
  }, 30_000);

for (const midRun of [false, true])
  test(`live command roots ${midRun ? "keep their directories once the process service is handed out mid-run" : "return their directories when nothing hands out the process service"}`, () => {
    runScript(
      commandRootScript(
        "none",
        `
        const values=Reflect.get(globalThis[Symbol.for("waffle.shared-memory.ledger")],"values");
        const before=directories();
        // A cat of an open stdin stays live until its input closes; its echo proves it runs.
        const live=()=>{
          let input,echoed;
          const echo=new Promise((resolve)=>{echoed=resolve});
          const stdin=new ReadableStream({start(controller){input=controller}});
          const command=runtime.spawn("/usr/bin/cat",["/dev/stdin"],{stdin,stdout:{onChunk:()=>{echoed()}}});
          input.enqueue(new TextEncoder().encode("x"));
          return {input,command,echo};
        };
        const first=live();
        await first.echo;
        ${midRun ? "await runtime.processes();" : ""}
        // A root adopted after the hand-out is exposed at adoption.
        const second=live();
        await second.echo;
        const roots=Reflect.get(broker,"commands").roots();
        assert.equal(roots.length,2);
        for (const root of roots) {
          assert.equal(values.get(root.directory)?.exposed,${midRun});
          assert.equal(values.get(root.commandTransfer)?.exposed,${midRun});
        }
        for (const {input,command} of [first,second]) {
          input.close();
          assert.deepEqual((await command.result).exit,{kind:"exited",code:0,status:0});
        }
        await settled();
        assert.equal(handedOut(),${midRun});
        assert.equal(directories(),before+${midRun ? 4 : 0});
      `,
      ),
    );
  }, 30_000);

test("a command killed right after adoption keeps its root's buffers until the command settles", () => {
  runScript(
    commandRootScript(
      "none",
      `
      const values=Reflect.get(globalThis[Symbol.for("waffle.shared-memory.ledger")],"values");
      const prototype=Object.getPrototypeOf(broker);
      const adopt=prototype.adoptCommandRoot;
      const retire=prototype.retireCommandRoot;
      let command, retiredState;
      // Killed once adopted, before its first spawn: the process owner never starts.
      prototype.adoptCommandRoot=async function(...args){
        await adopt.apply(this,args);
        void command.kill();
      };
      // run-command still holds the root after its retirement: give a refund every turn to land.
      prototype.retireCommandRoot=async function(root){
        await retire.call(this,root);
        for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
        retiredState=values.get(root.directory)?.state;
      };
      const before=directories();
      command=runtime.spawn("/usr/bin/cat",["/hello"]);
      assert.equal((await command.result).exit,null);
      assert.equal(Reflect.get(owner,"worker"),undefined);
      assert.equal(retiredState,"live");
      // Once the command settled, its root's buffers return.
      await settled();
      assert.equal(directories(),before);
    `,
    ),
  );
}, 30_000);

test("a processHost assigned after createRuntime never receives the runtime's roots", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {BrowserProcessBroker}=await import(${url("../browser/process-broker.ts")});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    const options={};
    const runtime=createRuntime(options);
    // The latch read the options at creation; a host added later would see the roots unlatched.
    let injected=0;
    options.processHost=(host)=>{injected++;return new BrowserProcessBroker(host)};
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    assert.equal(injected,0);
    await runtime.dispose();
  `);
});

for (const latched of [false, true])
  test(`a retired root's buffers ${latched ? "stay charged when the service is handed out before the owner's receipt" : "return when the owner's receipt arrives late"}`, () => {
    runScript(
      commandRootScript(
        "none",
        `
        // Hold the owner's root-retired receipts until the root has left the runtime's roots.
        const settle=Reflect.get(owner,"settleRelease");
        const held=[];
        owner.settleRelease=(key,dropped)=>{held.push(()=>settle.call(owner,key,dropped))};
        const before=directories();
        assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
        while (!held.length) await new Promise((resolve)=>setTimeout(resolve,5));
        assert.deepEqual(Reflect.get(broker,"commands").roots(),[]);
        ${latched ? "await runtime.processes();" : ""}
        owner.settleRelease=settle;
        for (const release of held) release();
        await settled();
        assert.equal(handedOut(),${latched});
        assert.equal(directories(),before+${latched ? 2 : 0});
      `,
      ),
    );
  }, 30_000);

for (const handle of ["transportFor", "networkPathScope", "launchWorker"] as const)
  test(`a lane the process service's ${handle} handed out keeps its charge after the run`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    runScript(`
      import assert from "node:assert/strict";
      const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
      const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
      const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
      globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
      const {createRuntime}=await import(${url("../runtime.ts")});
      const {commandOwners}=await import(${url("../browser/command-owner.ts")});
      let service, supervisor, commandBroker;
      const kept=[];
      const take={
        transportFor:(pid)=>service.transportFor(pid)?.data.filesystem.sab,
        networkPathScope:(pid)=>service.networkPathScope(supervisor.get(pid),3).filesystem.sab,
        launchWorker:()=>undefined,
      };
      // An embedder's launcher hands the lanes to its own Worker script.
      const launcher=(context,processes)=>{
        const handle=processes.launchWorker(context,{
          worker:${url("../browser/preview1-worker.ts")},
          request:{module:context.module,args:context.request.argv,env:context.request.env,interruptible:context.interruptible},
        });
        kept.push(commandBroker.transportFor(context.pid).data.filesystem.sab);
        return handle;
      };
      const runtime=createRuntime({
        sharedMemory:platform,
        onProcessAdmission:(event)=>{
          try {
            const sab=take.${handle}(event.pid);
            if (sab&&!kept.includes(sab)) kept.push(sab);
          } catch {}
        },
      });
      service=await runtime.processes();
      commandBroker=(await commandOwners.get(runtime)()).broker;
      supervisor=await service.ready();
      const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
      const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
      const cat=defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]});
      await installPrograms(runtime,[cat],"${handle}"==="launchWorker"?{launcher}:undefined);
      await runtime.filesystem.writeFile("/hello","hello");
      assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
      // Every image's stop and owner drop settled, and so did the kernel's releases.
      const owner=Reflect.get(Reflect.get(commandBroker,"owners"),"host");
      while (Reflect.get(owner,"guestLanes").size) await new Promise((resolve)=>setTimeout(resolve,5));
      await runtime.filesystem.drain();
      // The lanes left the runtime: only their receipts return them.
      assert.ok(kept.length>=1);
      const values=Reflect.get(ledger,"values");
      for (const sab of kept) assert.equal(values.get(sab)?.state,"live");
      await runtime.dispose();
    `);
  });

test("an embedder launch that throws keeps the lane it was handed", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const {BrowserProcessBroker}=await import(${url("../browser/process-broker.ts")});
    const errors=[];
    const runtime=createRuntime({
      sharedMemory:platform,
      processHost:(options)=>new BrowserProcessBroker({...options,onError:(error)=>errors.push(error)}),
    });
    await runtime.processes();
    const commandBroker=(await commandOwners.get(runtime)()).broker;
    let lane;
    // The embedder may already have passed the lanes on when its launch fails.
    const launcher=(context,processes)=>{
      lane=commandBroker.transportFor(context.pid).data.filesystem.sab;
      return processes.launchWorker(context,{
        worker:()=>{throw new Error("no Worker")},
        request:{module:context.module,args:context.request.argv,env:context.request.env},
      });
    };
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})],{launcher});
    await runtime.run("/usr/bin/cat",[]).catch(()=>{});
    await runtime.filesystem.drain();
    for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
    assert.ok(lane);
    assert.ok(errors.some((error)=>String(error).includes("no Worker")));
    assert.equal(Reflect.get(ledger,"values").get(lane)?.state,"live");
    await runtime.dispose();
  `);
});

test("a supervisor record's observation carries no filesystem lane", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {createRuntime}=await import(${url("../runtime.ts")});
    let supervisor;
    const observed=[];
    const runtime=createRuntime({
      onProcessAdmission:(event)=>{
        const observation=supervisor?.get(event.pid)?.observation;
        if (observation) observed.push(structuredClone(observation));
      },
    });
    supervisor=await (await runtime.processes()).ready();
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    assert.ok(observed.length>=1);
    for (const observation of observed) {
      assert.equal(observation.data,undefined);
      assert.deepEqual(Object.keys(observation).filter((key)=>!["kind","pid","lifetime","directory","slot","domain","source","bootstrapClaim"].includes(key)),[]);
    }
    await runtime.dispose();
  `);
});

test("a command root whose adoption fails after admission keeps its lane while its transport is served", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const {OwnerRoots}=await import(${url("../browser/process-broker/owner-roots.ts")});
    // The root's transport is admitted; the process owner then refuses it once.
    const registerRoot=OwnerRoots.prototype.registerRoot;
    let root;
    OwnerRoots.prototype.registerRoot=function(transport){
      OwnerRoots.prototype.registerRoot=registerRoot;
      root=transport.pid;
      throw new Error("owner refused the root");
    };
    const runtime=createRuntime({sharedMemory:platform});
    await runtime.processes();
    const commandBroker=(await commandOwners.get(runtime)()).broker;
    await assert.rejects(runtime.run("/usr/bin/true",[]),/owner refused the root/);
    await runtime.filesystem.drain();
    for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
    // The partial adoption left the root's transport, lane included, where transportFor serves it.
    const lane=commandBroker.transportFor(root)?.data.filesystem.sab;
    assert.ok(lane);
    const values=Reflect.get(ledger,"values");
    assert.equal(values.get(lane)?.state,"live");
    await runtime.dispose();
    assert.notEqual(values.get(lane)?.state,"live");
  `);
});

test("a command root whose admission fails returns its private lane", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    // Room for a lane, not for the root's process directory.
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(9_800_000),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {createRuntime}=await import(${url("../runtime.ts")});
    const runtime=createRuntime({sharedMemory:platform});
    await runtime.filesystem.ready();
    const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root").length;
    const before=lanes();
    await assert.rejects(runtime.run("/usr/bin/true",[]));
    const deadline=Date.now()+2000;
    while (lanes()!==before&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,10));
    assert.equal(lanes(),before);
    await runtime.dispose();
  `);
});

test("a command whose request area is denied fails its run and installs nothing", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    // Deny exactly an image's request body region: a growable control buffer of 128 KiB.
    let deny=false,denied=0;
    const open=ledger.openRuntime.bind(ledger);
    ledger.openRuntime=(value)=>{
      const reservations=open(value);
      const buffer=reservations.buffer.bind(reservations);
      reservations.buffer=(label,shape)=>{
        if(deny&&label==="control"&&shape.kind==="growable-buffer"&&Number(shape.maximum)===131072){
          denied++;
          throw new Error("request area denied");
        }
        return buffer(label,shape);
      };
      return reservations;
    };
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    const runtime=createRuntime({sharedMemory:platform});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    const run=()=>runtime.run("/usr/bin/cat",["/hello"]);
    const first=await run();
    assert.deepEqual(first.exit,{kind:"exited",code:0,status:0},JSON.stringify(first));
    // Every image's request area: its 24-byte lane and its body region charged at 128 KiB. (The
    // root's directory goes back with its transport, through finalization this script withholds.)
    const charges=()=>{
      const control=runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="control");
      return {
        lanes:control.filter((holder)=>Number(holder.declaredBytes)===24).length,
        bodies:control.filter((holder)=>Number(holder.declaredBytes)===131072).length,
      };
    };
    const settle=async(expected)=>{
      const deadline=Date.now()+5000;
      while(JSON.stringify(charges())!==JSON.stringify(expected)&&Date.now()<deadline)await new Promise((resolve)=>setTimeout(resolve,10));
    };
    const before={lanes:0,bodies:0};
    await settle(before);
    assert.deepEqual(charges(),before,"the first run returned its charges");
    deny=true;
    await assert.rejects(run(),/request area denied/);
    assert.equal(denied,1);
    await settle(before);
    assert.deepEqual(charges(),before,"a denied admission returns every charge it took");
    deny=false;
    // The positive control: the next run is admitted and runs.
    assert.deepEqual((await run()).exit,{kind:"exited",code:0,status:0});
    await runtime.dispose();
  `);
}, 30_000);
