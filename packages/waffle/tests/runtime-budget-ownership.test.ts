import { expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import wabt from "wabt"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("rejected construction cannot disable the active bounded platform or its admission", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `
  const result = spawnSync(process.execPath, ["--eval", source], {
    encoding: "utf8",
    timeout: CHILD_LIMIT_MS,
  })
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

/**
 * Script lines, with `runtime`, `service` and `commandOwners` in scope: every image's stop and
 * owner drop settled, and so did the kernel's releases.
 */
const settled = `
  const owner=Reflect.get(Reflect.get((await commandOwners.get(runtime)()).broker,"owners"),"host");
  while (Reflect.get(owner,"guestLanes").size) await new Promise((resolve)=>setTimeout(resolve,5));
  await runtime.filesystem.drain();
`

function runScript(source: string) {
  const result = spawnSync(process.execPath, ["--eval", source], {
    encoding: "utf8",
    timeout: 20_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
}

test("a failed filesystem stop keeps the runtime's charges and the page guard", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {declareSharedMemoryPlatform,bytes} from ${url("../memory/index.ts")};
    import {SharedFilesystem} from ${url("../browser/shared-fs.ts")};
    // A stop that fails before the Workers are terminated, as a throw in teardown would.
    SharedFilesystem.prototype.retire=async function(){throw new Error("filesystem stop failed")};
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
  `)
})

for (const { stopFailures, fenceFails } of [
  { stopFailures: 1, fenceFails: false },
  { stopFailures: 4, fenceFails: false },
  { stopFailures: 1, fenceFails: true },
  { stopFailures: 3, fenceFails: true },
]) {
  const fence = fenceFails ? "a rejected controller fence" : "a working controller fence"
  test(`runtime retries ${stopFailures} failed owner stops with ${fence}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
        // The embedder's owner Worker received the authority lane: it waits for its receipt, and
        // every filesystem lane stays charged with the page guard.
        const values=Reflect.get(globalThis[Symbol.for("waffle.shared-memory.ledger")],"values");
        assert.equal(values.get(authority)?.exposed,true);
        assert.deepEqual(lanes(),before);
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
  `)
  })
}

for (const [kind, ending] of [
  ["adopted", "fault"],
  ["adopted", "disposal"],
  ["command", "fault"],
  ["command", "disposal"],
] as const) {
  test(`the owner keeps its ${kind} root backing charged through failed ${ending}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
    `)
  }, 30_000)
}

for (const [source, ending] of [
  ["command", "fault"],
  ["command", "disposal"],
  ["page image", "fault"],
  ["page image", "disposal"],
] as const) {
  test(`an accepted ${source} spawn keeps its request area charged through failed ${ending}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
    `)
  }, 30_000)
}

test("a launched child's pipe ring and receipt-bound lifetime are charged on the page", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
}, 30_000)

async function compileInheritedBackingProgram(): Promise<string> {
  const compiler = await wabt()
  const module = compiler.parseWat(
    "inherited-backing.wat",
    '(module (memory (export "memory") 1 1) (func (export "_start")))',
  )
  try {
    return JSON.stringify(Array.from(module.toBinary({}).buffer))
  } finally {
    module.destroy()
  }
}

function inheritedBackingScript(program: string, body: string): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  const worker = JSON.stringify(
    new URL("./fixtures/inherited-backing-worker.ts", import.meta.url).href,
  )
  return `
    import assert from "node:assert/strict";
    import {BrowserProcessBroker} from ${url("../browser/process-broker.ts")};
    import {DescriptorTable} from ${url("../core/descriptors.ts")};
    import {allocateSharedControl} from ${url("../memory/control.ts")};
    import {bytes,declareSharedMemoryPlatform} from ${url("../memory/index.ts")};
    import {createWorkerProcessTransport,WorkerProcessClient} from ${url("../proc/worker-client.ts")};
    import {publishHostSpawn} from ${url("../proc/owner/host-spawn.ts")};
    import {SignalClaim} from ${url("../proc/signals.ts")};
    import {createRuntime} from ${url("../runtime.ts")};
    import {collectGarbage} from ${url("./collect-garbage.ts")};
    let broker;
    const markers=new Int32Array(new SharedArrayBuffer(16));
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(8*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const runtime=createRuntime({
      sharedMemory:platform,
      processHost:(options)=>(broker=new BrowserProcessBroker(options)),
    });
    const descriptors=new DescriptorTable();
    const worker=new URL(${worker});
    try {
      await runtime.filesystem.ready();
      runtime.registerAdapter("inheritance-probe",(context,service)=>service.launchWorker(context,{
        worker,request:{module:context.module,args:context.request.argv,env:{},markers},
      }));
      runtime.registerProgram("/bin/inherit",{source:new Uint8Array(${program}),adapter:"inheritance-probe"});
      await runtime.filesystem.writeFile("/bin/inherit",new Uint8Array(),{mode:0o755});
      const service=await runtime.processes();
      const root=createWorkerProcessTransport({identity:runtime.identities.buffer});
      root.data={filesystem:runtime.filesystem.createIdentity()};
      await service.adoptRuntimeRoot(root,{memory:[]});
      const supervisor=await broker.ready();
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const values=Reflect.get(ledger,"values");
      const holders=Reflect.get(ledger,"holders");

      async function launchChild() {
        const probe=allocateSharedControl(256);
        Atomics.store(new Int32Array(probe),0,42);
        const id=values.get(probe).id;
        const client=new WorkerProcessClient({
          signalClaim:SignalClaim.MAIN,
          transport:root,
          descriptors,
          processOwner:service.processOwner(root.pid),
          describeSpawn:()=>({data:{probe}}),
          codec:{export(){throw Error("Unexpected descriptor export")},import(){throw Error("Unexpected descriptor import")},discard(){}},
          postMessage:(message)=>{void broker.runtimeMessage(message,root.pid)},
        });
        const pid=await publishHostSpawn(client,root.pid,{executable:"/bin/inherit",argv:["child"],env:{},cwd:"/",job:-1,fds:[]});
        return {id,pid};
      }

      ${body}
    } finally {
      Atomics.store(markers,2,1);
      Atomics.notify(markers,2);
      descriptors.dispose();
      await runtime.dispose();
    }
  `
}

test("a grandchild keeps the page charge after its parent is reaped", async () => {
  const program = await compileInheritedBackingProgram()
  runScript(
    inheritedBackingScript(
      program,
      `
      const child=await launchChild();
      await service.admitted(child.pid);
      assert.deepEqual(await supervisor.waitForExit(root.pid,child.pid),{kind:"exited",code:0,status:0});
      supervisor.reap(root.pid,child.pid);
      assert.ok(Atomics.load(markers,0)>child.pid,"the child launched a grandchild");
      const deadline=performance.now()+10_000;
      while (Atomics.load(markers,1)===0||broker.transportFor(child.pid)||
          broker.workerMemory().some((entry)=>entry.pid===child.pid)) {
        if(performance.now()>=deadline)throw new Error("Grandchild did not start and child did not retire");
        await Bun.sleep(2);
      }
      assert.equal(Atomics.load(markers,1),42);
      await collectGarbage();
      assert.equal(holders.get(child.id)?.chargedBytes,256);
      Atomics.store(markers,2,1);
      Atomics.notify(markers,2);
      while (Atomics.load(markers,3)===0) {
        if(performance.now()>=deadline)throw new Error("Grandchild did not read the inherited backing");
        await Bun.sleep(2);
      }
      assert.equal(Atomics.load(markers,3),42);
      `,
    ),
  )
}, 30_000)

test("a grandchild retains inherited page charges after its root image and parent settle until it stops", async () => {
  const program = await compileInheritedBackingProgram()
  runScript(
    inheritedBackingScript(
      program,
      `
      const ownerHost=Reflect.get(Reflect.get(broker,"owners"),"host");
      const ownerBackings=Reflect.get(ownerHost,"ownerBackings");
      const pageSent=Reflect.get(ownerHost,"pageSent");

      function imageKeyFor(pid) {
        for (const [key,backing] of ownerBackings) {
          if ("registration" in backing && backing.registration.type==="image" && backing.registration.pid===pid)
            return key;
        }
        return undefined;
      }

      async function waitFor(predicate,what) {
        const deadline=performance.now()+10_000;
        while (!predicate()) {
          if (performance.now()>=deadline) throw new Error(what);
          await Bun.sleep(2);
        }
      }

      const child=await launchChild();
      await service.admitted(child.pid);
      const rootImageKey=imageKeyFor(root.pid);
      assert.ok(rootImageKey!==undefined,"root image is registered");

      await waitFor(
        ()=>Atomics.load(markers,0)>child.pid&&Atomics.load(markers,1)===42,
        "grandchild did not start and read probe",
      );
      const grandchildPid=Atomics.load(markers,0);
      await waitFor(()=>imageKeyFor(grandchildPid)!==undefined,"grandchild image did not register");
      const grandchildImageKey=imageKeyFor(grandchildPid);

      // Retire the original parent image and wait for both parent and intermediate child to settle.
      ownerHost.retireImage(rootImageKey);
      assert.deepEqual(await supervisor.waitForExit(root.pid,child.pid),{kind:"exited",code:0,status:0});
      supervisor.reap(root.pid,child.pid);
      await waitFor(
        ()=>!ownerBackings.has(rootImageKey)&&!pageSent.has(rootImageKey)&&imageKeyFor(child.pid)===undefined&&
            !broker.transportFor(child.pid)&&!broker.workerMemory().some((entry)=>entry.pid===child.pid),
        "root image and intermediate child did not settle",
      );
      assert.equal(ownerBackings.has(grandchildImageKey),true);

      await collectGarbage();
      assert.equal(holders.get(child.id)?.chargedBytes,256,"grandchild must keep inherited page charge");

      const grandchildExit=Promise.withResolvers();
      const stopObserving=supervisor.onChildExit((event)=>{
        if (event.pid===grandchildPid) grandchildExit.resolve(event.result);
      });
      try {
        Atomics.store(markers,2,1);
        Atomics.notify(markers,2);
        await waitFor(()=>Atomics.load(markers,3)===42,"grandchild did not read the inherited backing");
        assert.deepEqual(await grandchildExit.promise,{kind:"exited",code:0,status:0});
      } finally {
        stopObserving();
      }
      await waitFor(
        ()=>!ownerBackings.has(grandchildImageKey)&&!broker.transportFor(grandchildPid)&&
            !broker.workerMemory().some((entry)=>entry.pid===grandchildPid),
        "grandchild did not stop and settle",
      );

      // Once the grandchild stops and settles, the inherited charge releases before runtime disposal.
      assert.ok(
        await collectGarbage(()=>!holders.has(child.id)),
        "inherited page charge stayed retained after grandchild stopped",
      );
      assert.equal(holders.has(child.id),false);
      `,
    ),
  )
}, 30_000)

test("a startup observer that throws after the filesystem Worker exists stops that Worker", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("an exit-watch post that throws before the filesystem client exists stops the Worker and keeps that error", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("an adopted root's control buffers stay charged while its embedder still holds them", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("a startup whose Worker cannot be stopped keeps the runtime's charges and the page guard", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("an owner whose exit is unproven keeps its authority lane charged past runtime disposal", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {commandOwners} from ${url("../browser/command-owner.ts")};
    import {PipePublicationRegistry} from ${url("../proc/pipes.ts")};
    import {createWorkerProcessTransport} from ${url("../proc/worker-client.ts")};
    // The runtime's own owner Worker: nothing hands its lanes out.
    const runtime=createRuntime();
    await runtime.filesystem.ready();
    const command=await commandOwners.get(runtime)();
    const host=Reflect.get(Reflect.get(command.broker,"owners"),"host");
    const root=createWorkerProcessTransport({identity:runtime.identities.buffer});
    root.data={pipeRegistry:new PipePublicationRegistry().handle()};
    const filesystem=command.identity();
    host.registerImage(host.registerRoot(root,filesystem),root,filesystem);
    const backings=Reflect.get(host,"ownerBackings");
    const held=()=>Array.from(backings).find(([key])=>typeof key==="symbol")?.[1].buffers[0];
    while(!held()) await new Promise((resolve)=>setTimeout(resolve,5));
    const authority=held();
    const worker=Reflect.get(host,"worker");
    // The stop is asked for and returns, but nothing proves the owner exited yet.
    worker.terminate=()=>{};
    try {
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const values=Reflect.get(ledger,"values");
      const charged=()=>Reflect.get(ledger,"holders").has(values.get(authority)?.id);
      await runtime.dispose();
      // Disposal finished without the owner's proof: its lane stays charged for it.
      assert.equal(values.get(authority)?.state,"awaiting-collection");
      assert.ok(charged());
      // The owner's exit, proven late, returns the charge.
      Worker.prototype.terminate.call(worker);
      for(let turn=0;turn<2000&&charged();turn++) await new Promise((resolve)=>setTimeout(resolve,5));
      assert.ok(!charged());
    } finally {
      Worker.prototype.terminate.call(worker);
    }
    process.exit(0);
  `)
})

for (const failures of [1, Infinity])
  test(`an OPFS Worker whose ${failures === 1 ? "first stop" : "every stop"} throws is stopped before the runtime lets go`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
    `)
  })

test("repeated runtime.run commands return their filesystem lanes with finalization withheld", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    // The page ledger, installed first, never receives a finalization callback.
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const runtime=createRuntime({sharedMemory:platform});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root").length;
    assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    { ${settled} }
    const settledCount=lanes();
    // Each run's command root and its child each had a lane of their own.
    for (let cycle=0;cycle<6;cycle++) await runtime.run("/usr/bin/cat",["/hello"]);
    { ${settled} }
    assert.equal(lanes(),settledCount);
    await runtime.dispose();
  `)
})

test("runtime.run returns its child's filesystem lane after the lagging kernel exit ack settles", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const {runtimeKernelWorker}=await import(${url("../browser/shared-fs.ts")});
    const {kernelWorkerClass}=await import(${url("./fixtures/runtime-kernel-worker.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const {KernelRequestType}=await import(${url("../vfs/worker/protocol.ts")});
    const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
    const charged=(sab)=>Reflect.get(ledger,"holders").has(Reflect.get(ledger,"values").get(sab)?.id);
    let runtime;
    /** The child image whose filesystem context is \`context\`, read from the page's broker. */
    const imageOf=async(context)=>{
      const images=Reflect.get((await commandOwners.get(runtime)()).broker,"images");
      return Array.from(Reflect.get(images,"children").values()).find((child)=>child.filesystem.contextKey===context);
    };
    /** Resolves once the child image's Worker and native resources have stopped. */
    const nativelyStopped=async(context)=>{
      const child=await imageOf(context);
      assert.ok(child,"the child image is live when its exit reaches the kernel");
      while (!child.nativeStopping) await new Promise((resolve)=>setTimeout(resolve,5));
      await child.nativeStopping;
    };
    let childContext;
    let childLane;
    let heldExit;
    let gated=0;
    let chargedAtAck;
    // The runtime's own kernel, run in this realm, holds its reply to the child's exit until the
    // child's Worker has stopped. The page posts that exit when the guest reports it, before the
    // Worker stops. The physical stop waits for this reply before the child's lanes stop, and the
    // lane's charge waits for it again in \`releaseChargeOnKernel\`.
    class LaggingExitAck extends kernelWorkerClass() {
      postMessage(message){
        if (message.type===KernelRequestType.ATTACH_SPAWNED_LANE) {
          childContext=message.context;
          childLane=message.sab;
        }
        if (message.type===KernelRequestType.EXIT_PROCESS&&message.context===childContext) {
          gated++;
          heldExit=message.id;
        }
        super.postMessage(message);
      }
      deliver(data){
        if (heldExit===undefined||data?.id!==heldExit) return super.deliver(data);
        heldExit=undefined;
        void nativelyStopped(childContext).then(()=>setImmediate(()=>{
          chargedAtAck=charged(childLane);
          super.deliver(data);
        }));
      }
    }
    runtime=createRuntime({sharedMemory:platform,workers:{fs:runtimeKernelWorker(()=>new LaggingExitAck())}});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    const lanes=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="filesystem-root").length;
    const before=lanes();
    assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    ${settled}
    assert.equal(gated,1);
    // The child's lane was still charged when its exit was acknowledged, and returned after.
    assert.equal(chargedAtAck,true);
    assert.equal(charged(childLane),false);
    assert.equal(lanes(),before);
    await runtime.dispose();
  `)
})

test("a filesystem lane collected before its kernel exit resolves still returns its charge", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const {collectGarbage}=await import(${url("./collect-garbage.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    const {SharedFilesystem,runtimeKernelWorker}=await import(${url("../browser/shared-fs.ts")});
    const {kernelWorkerClass}=await import(${url("./fixtures/runtime-kernel-worker.ts")});
    const {KernelRequestType}=await import(${url("../vfs/worker/protocol.ts")});
    const gate=Promise.withResolvers();
    let heldExit;
    let held=false;
    // The runtime's own kernel, run in this realm, holds its first process exit's reply.
    class HeldExit extends kernelWorkerClass() {
      postMessage(message){
        if (heldExit===undefined&&message.type===KernelRequestType.EXIT_PROCESS&&message.context>=2) heldExit=message.id;
        super.postMessage(message);
      }
      deliver(data){
        if (held||heldExit===undefined||data?.id!==heldExit) return super.deliver(data);
        held=true;
        void gate.promise.then(()=>super.deliver(data));
      }
    }
    const reservations=globalThis[Symbol.for("waffle.shared-memory.ledger")].openRuntime(platform);
    const fs=new SharedFilesystem({storage:"memory",worker:runtimeKernelWorker(()=>new HeldExit())},undefined,reservations);
    await fs.ready();
    const lanes=()=>reservations.snapshot().holders.filter((holder)=>holder.label==="filesystem-root").length;
    const before=lanes();
    let ref;
    {
      const identity=fs.createPrivateIdentity();
      ref=new WeakRef(identity.sab);
      fs.reap(identity);
      fs.releaseLanes(identity,true);
    }
    assert.equal(lanes(),before+1);
    assert.ok(await collectGarbage(()=>ref.deref()===undefined),"unreferenced lane was collected before kernel exit");
    assert.equal(held,true);
    gate.resolve();
    await fs.drain();
    assert.equal(lanes(),before);
    await fs.dispose();
    reservations.dispose();
  `)
})

/**
 * Every way the process service, or a record that names a process directory, leaves the
 * runtime. Each one latches before the hand-out, and the command roots' buffers then stay
 * charged until their receipts. `none` and `filesystemWorker` hand nothing out.
 */
const handOuts = {
  // runtime.run reaches the process layer only through the private command-owner channel.
  none: { runtime: "", setup: "", install: "", program: "" },
  // An embedder filesystem Worker receives process lanes and, for `/proc`, every root's directory.
  filesystemWorker: {
    runtime: `workers:{fs:()=>new Worker(fsUrl,{type:"module"})},`,
    setup: "",
    install: "",
    program: "",
  },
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
  // An inherited getter that names the custom launcher only on its first read.
  installProgramsLauncherGetter: {
    runtime: "",
    setup: "",
    install: ",Object.create({get launcher(){return launcherReads++<1?launcher:undefined}})",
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
} as const

/** Script prelude: a page ledger without finalization, a runtime, and an installed cat. */
/** How a command-root script builds its runtime; `prelude` runs before `createRuntime`. */
interface HandOut {
  readonly runtime: string
  readonly setup: string
  readonly install: string
  readonly program: string
  readonly prelude?: string
}

function commandRootScript(handOut: keyof typeof handOuts | HandOut, body: string): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  const config: HandOut = typeof handOut === "string" ? handOuts[handOut] : handOut
  const { runtime, setup, install, program } = config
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
    const fsUrl=new URL(${url("../browser/fs-worker.ts")});
    ${config.prelude ?? ""}
    const runtime=createRuntime({${runtime}sharedMemory:platform});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    // An embedder's own launcher receives the process service with each launch.
    let launched=0;
    const launcher=(context,processes)=>(launched++,processes.launchWorker(context,{
      worker:${url("../browser/preview1-worker.ts")},
      request:{module:context.module,args:context.request.argv,env:context.request.env,interruptible:context.interruptible},
    }));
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
  `
}

/** The cases that never hand out the process service: their command roots' buffers return. */
const handsNothingOut = new Set<keyof typeof handOuts>(["none", "filesystemWorker"])

/**
 * The process directories and pipe registries four runs leave charged. An embedder `workers.fs`
 * Worker receives each root's directory for `/proc`, so the directories stay with their receipts.
 */
function retainedDirectoryCharges(handOut: keyof typeof handOuts): number {
  if (handOut === "none") return 0
  if (handOut === "filesystemWorker") return 4
  return 8
}

function commandRootCase(handOut: keyof typeof handOuts): string {
  if (handOut === "none")
    return "return their roots' process directories with finalization withheld"
  if (handOut === "filesystemWorker")
    return "return their roots' pipe registries and keep the directories an embedder kernel maps"
  return `keep their roots' process directories once ${handOut} handed out the process service`
}

for (const handOut of Object.keys(handOuts) as (keyof typeof handOuts)[])
  test(`repeated runtime.run commands ${commandRootCase(handOut)}`, () => {
    runScript(
      commandRootScript(
        handOut,
        `
        // Each command root's exec transfer, recorded as the runtime adopts the root.
        const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
        const transfers=[];
        const adoptCommandRoot=broker.adoptCommandRoot.bind(broker);
        broker.adoptCommandRoot=(root,...rest)=>(transfers.push(root.commandTransfer),adoptCommandRoot(root,...rest));
        const charged=(sab)=>Reflect.get(ledger,"holders").has(Reflect.get(ledger,"values").get(sab)?.id);
        const before=directories();
        for (let cycle=0;cycle<4;cycle++) {
          assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
          await settled();
        }
        assert.equal(handedOut(),${!handsNothingOut.has(handOut)});
        assert.equal(launched,${handOut.startsWith("installProgramsLauncher") ? 4 : 0});
        assert.equal(directories(),before+${retainedDirectoryCharges(handOut)});
        // Each root's exec transfer returns with its directory, or stays with it.
        assert.equal(transfers.length,4);
        assert.equal(transfers.filter(charged).length,${handsNothingOut.has(handOut) ? 0 : 4});
      `,
      ),
    )
  }, 30_000)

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
    )
  }, 30_000)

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
  )
}, 30_000)

test("a processHost assigned after createRuntime never receives the runtime's roots", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

for (const latched of [false, true])
  test(`a retired root's buffers ${latched ? "stay charged when the service is handed out before the owner's receipt" : "return when the owner's receipt arrives late"}`, () => {
    runScript(
      commandRootScript(
        "none",
        `
        const {collectGarbage}=await import(${JSON.stringify(new URL("./collect-garbage.ts", import.meta.url).href)});
        // Hold the owner's root-retired receipts until the root has left the runtime's roots.
        const settle=Reflect.get(owner,"settleRelease");
        const held=[];
        owner.settleRelease=(key,dropped)=>{held.push(()=>settle.call(owner,key,dropped))};
        const before=directories();
        assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
        while (!held.length) await new Promise((resolve)=>setTimeout(resolve,5));
        assert.deepEqual(Reflect.get(broker,"commands").roots(),[]);
        ${latched ? "await runtime.processes();" : "await collectGarbage();"}
        owner.settleRelease=settle;
        for (const release of held) release();
        await settled();
        assert.equal(handedOut(),${latched});
        assert.equal(directories(),before+${latched ? 2 : 0});
      `,
      ),
    )
  }, 30_000)

for (const retry of [false, true])
  test(`a private command root refunds all its buffers when the owner ${retry ? "stops on retry" : "stops before acknowledging retirement"}`, () => {
    runScript(
      commandRootScript(
        "none",
        `
        const run=()=>runtime.run("/usr/bin/cat",["/hello"]);
        assert.equal((await run()).exit.code,0);
        await settled();
        const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
        const values=Reflect.get(ledger,"values");
        const holders=Reflect.get(ledger,"holders");
        const worker=Reflect.get(owner,"worker");
        const receive=worker.onmessage;
        worker.onmessage=(event)=>{
          if (event.data.type!=="root-retired") receive(event);
        };
        const stop=worker.terminate.bind(worker);
        const stopFailure=new Error("owner stop refused");
        const reported=[];
        const report=broker.report;
        broker.report=function(error){
          if (error===stopFailure) reported.push(error);
          else report.call(this,error);
        };
        let refused=${retry};
        worker.terminate=()=>{
          if (!refused) return stop();
          refused=false;
          throw stopFailure;
        };
        const retire=broker.retireCommandRoot;
        let buffers;
        broker.retireCommandRoot=function(root){
          buffers=[root.directory,root.commandTransfer,root.data.pipeRegistry.buffer];
          return retire.call(this,root);
        };
        assert.equal((await run()).exit.code,0);
        const charged=()=>buffers.map((buffer)=>holders.has(values.get(buffer).id));
        assert.equal(Reflect.get(owner,"releasing").size,1);
        assert.deepEqual(charged(),[true,true,true]);
        owner.dispose();
        if (${retry}) {
          assert.match(owner.stopFailure.error.message,/owner stop refused/);
          assert.deepEqual(charged(),[true,true,true]);
          owner.retryStop();
        }
        assert.equal(owner.stopFailure,undefined);
        await settled();
        assert.deepEqual(charged(),[false,false,false]);
        assert.equal(reported.length,${retry ? 1 : 0});
      `,
      ),
    )
  }, 30_000)

test("a command root's directory stays charged until the kernel drops its /proc mapping", () => {
  runScript(
    commandRootScript(
      "none",
      `
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const charged=(sab)=>Reflect.get(ledger,"holders").has(Reflect.get(ledger,"values").get(sab)?.id);
      // The kernel maps each root's directory for /proc; hold back its answer to each drop.
      const filesystem=Reflect.get(broker,"options").filesystem;
      const post=filesystem.setProcessDirectory;
      const held=[];
      filesystem.setProcessDirectory=(root,directory)=>{
        const answered=post(root,directory);
        if (directory) return answered;
        return new Promise((resolve)=>held.push(()=>answered.then(resolve)));
      };
      let directory;
      const retire=broker.retireCommandRoot;
      broker.retireCommandRoot=function(root){
        directory=root.directory;
        return retire.call(this,root);
      };
      assert.equal((await runtime.run("/usr/bin/cat",["/hello"])).exit.code,0);
      await settled();
      assert.equal(held.length,1);
      assert.equal(charged(directory),true);
      for (const release of held) release();
      await settled();
      assert.equal(charged(directory),false);
    `,
    ),
  )
}, 30_000)

test("a /proc drop the kernel rejects keeps the directory charged until the kernel's stop is proven", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  // The runtime's own kernel, run in this realm, answers each /proc drop as a lost kernel would.
  const lostDrops: HandOut = {
    prelude: `
      const {runtimeKernelWorker}=await import(${url("../browser/shared-fs.ts")});
      const {kernelWorkerClass}=await import(${url("./fixtures/runtime-kernel-worker.ts")});
      let rejected=0;
      class LostDrops extends kernelWorkerClass() {
        postMessage(message){
          if (message.type!=="setProcessDirectory"||message.directory) return super.postMessage(message);
          rejected++;
          this.deliver({id:message.id,ok:false,message:"filesystem kernel lost"});
        }
      }
      const lostDropsKernel=runtimeKernelWorker(()=>new LostDrops());
    `,
    runtime: "workers:{fs:lostDropsKernel},",
    setup: "",
    install: "",
    program: "",
  }
  runScript(
    commandRootScript(
      lostDrops,
      `
      const ledger=globalThis[Symbol.for("waffle.shared-memory.ledger")];
      const charged=(sab)=>Reflect.get(ledger,"holders").has(Reflect.get(ledger,"values").get(sab)?.id);
      let directory;
      const retire=broker.retireCommandRoot;
      broker.retireCommandRoot=function(root){
        directory=root.directory;
        return retire.call(this,root);
      };
      assert.equal((await runtime.run("/usr/bin/cat",["/hello"])).exit.code,0);
      await settled();
      assert.equal(rejected,1);
      // The kernel may still map the buffer: only its proven stop returns the charge.
      assert.equal(charged(directory),true);
      await runtime.dispose();
      assert.equal(charged(directory),false);
    `,
    ),
  )
}, 30_000)

/**
 * Every hand-out of a process's lanes, through the process service or the exported broker an
 * injected processHost owns, and through an embedder Worker that records what it is posted.
 * None pins a lane through `transportFor` itself: the hand-out under test is the only exposure.
 */
const laneHandOuts = [
  ["service", "transportFor"],
  ["service", "networkPathScope"],
  ["service", "launchWorker"],
  ["broker", "transportFor"],
  ["broker", "networkPathScope"],
  ["broker", "launchWorker"],
  ["preview1Worker", "launch"],
] as const

for (const [via, handle] of laneHandOuts)
  test(`a lane handed out through the ${via}'s ${handle} keeps its charge after the run`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
    runScript(`
      import assert from "node:assert/strict";
      const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
      const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
      const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
      globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
      const {createRuntime}=await import(${url("../runtime.ts")});
      const {commandOwners}=await import(${url("../browser/command-owner.ts")});
      const {BrowserProcessBroker}=await import(${url("../browser/process-broker.ts")});
      const preview1Url=new URL(${url("../browser/preview1-worker.ts")});
      let service, supervisor, broker;
      const kept=[];
      // An embedder Worker: it keeps every lane it is posted, then runs the stock script.
      const recording=()=>{
        const worker=new Worker(preview1Url,{type:"module"});
        const post=worker.postMessage.bind(worker);
        worker.postMessage=(message,transfer)=>{
          const sab=message?.runtimeProcess?.data?.filesystem?.sab;
          if (sab&&!kept.includes(sab)) kept.push(sab);
          return post(message,transfer);
        };
        return worker;
      };
      const handOut=()=>"${via}"==="broker"?broker:service;
      const take={
        transportFor:(pid)=>handOut().transportFor(pid)?.data.filesystem.sab,
        networkPathScope:(pid)=>handOut().networkPathScope(supervisor.get(pid),3).filesystem.sab,
        launchWorker:()=>undefined,
        launch:()=>undefined,
      };
      // An embedder's launcher hands the lanes to its own Worker.
      const launcher=(context,processes)=>("${via}"==="broker"?broker:processes).launchWorker(context,{
        worker:recording,
        request:{module:context.module,args:context.request.argv,env:context.request.env,interruptible:context.interruptible},
      });
      const runtime=createRuntime({
        sharedMemory:platform,
        ${via === "broker" ? "processHost:(options)=>(broker=new BrowserProcessBroker(options))," : ""}
        ${via === "preview1Worker" ? "workers:{preview1:recording}," : ""}
        onProcessAdmission:(event)=>{
          try {
            const sab=take.${handle}(event.pid);
            if (sab&&!kept.includes(sab)) kept.push(sab);
          } catch {}
        },
      });
      ${via === "preview1Worker" ? "" : "service=await runtime.processes();supervisor=await service.ready();"}
      const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
      const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
      const cat=defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]});
      await installPrograms(runtime,[cat],"${handle}"==="launchWorker"?{launcher}:undefined);
      await runtime.filesystem.writeFile("/hello","hello");
      assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
      ${settled}
      // The lanes left the runtime: only their receipts return them.
      assert.ok(kept.length>=1);
      const values=Reflect.get(ledger,"values");
      for (const sab of kept) assert.equal(values.get(sab)?.state,"live");
      await runtime.dispose();
    `)
  })

/** An injected processHost whose filesystem adapter neither refunds through nor exposes lanes. */
function hookLessHost(adapter: string, body: string): string {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  return `
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const values=Reflect.get(ledger,"values");
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {BrowserProcessBroker}=await import(${url("../browser/process-broker.ts")});
    let broker;
    const runtime=createRuntime({
      sharedMemory:platform,
      processHost:(options)=>{
        const {releaseLanes,exposeProcess,...filesystem}=options.filesystem;
        ${adapter}
        return (broker=new BrowserProcessBroker({...options,filesystem,onError:()=>{}}));
      },
    });
    const service=await runtime.processes();
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    ${body}
  `
}

test("an injected filesystem Worker keeps exactly the lanes it receives through disposal", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    // An embedder's filesystem Worker: it keeps every lane the page attaches to it.
    const kept=[];
    const fsWorker=()=>{
      const worker=new Worker(new URL(${url("../browser/fs-worker.ts")}),{type:"module"});
      const post=worker.postMessage.bind(worker);
      worker.postMessage=(message,transfer)=>{
        const attach=message?.type==="attachSpawnedLane"||message?.type==="attachLane";
        if (attach&&!kept.includes(message.sab)) kept.push(message.sab);
        return post(message,transfer);
      };
      return worker;
    };
    const runtime=createRuntime({sharedMemory:platform,workers:{fs:fsWorker}});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    for (let run=0;run<4;run++)
      assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
    ${settled}
    assert.ok(kept.length>=4);
    await runtime.dispose();
    // The lanes left the runtime with its filesystem Worker: only their receipts return them.
    const holders=Reflect.get(ledger,"holders");
    const values=Reflect.get(ledger,"values");
    for (const sab of kept) assert.ok(holders.has(values.get(sab)?.id));
    // Every other lane, such as each command root's own, never reached it and returned.
    const keptIds=new Set(Array.from(kept,(sab)=>values.get(sab)?.id));
    const lanes=Array.from(holders.values()).filter((holder)=>holder.label==="filesystem-root");
    assert.deepEqual(lanes.filter((holder)=>!keptIds.has(holder.id)).map((holder)=>holder.id),[]);
  `)
}, 30_000)

test("a lane an injected processHost handed out keeps its charge through disposal", () => {
  runScript(
    hookLessHost(
      "",
      `
      const kept=[];
      const stop=setInterval(()=>{
        for (let pid=1;pid<16;pid++) {
          const sab=service.transportFor(pid)?.data?.filesystem?.sab;
          if (sab&&!kept.includes(sab)) kept.push(sab);
        }
      },0);
      assert.deepEqual((await runtime.run("/usr/bin/cat",["/hello"])).exit,{kind:"exited",code:0,status:0});
      clearInterval(stop);
      assert.ok(kept.length>=1);
      await runtime.dispose();
      // Disposal refunds what it proves unreachable; these lanes left the runtime.
      const holders=Reflect.get(ledger,"holders");
      for (const sab of kept) assert.ok(holders.has(values.get(sab)?.id));
    `,
    ),
  )
}, 30_000)

test("a filesystem adapter that refunds inside its attach rollback cannot refund a handed-out lane", () => {
  runScript(
    hookLessHost(
      `
        // The adapter skips the spare pool as asked, then refunds the lane on its own.
        filesystem.attachSpawned=async(template,child)=>{
          const staged=await options.filesystem.attachSpawned(template,child);
          return {...staged,rollback:async()=>{
            await staged.rollback(false);
            options.reservations.release("filesystem-root",staged.identity.sab);
          }};
        };
      `,
      `
      // The page refuses the child after publishing its transport; the embedder takes it.
      const commands=Reflect.get(broker,"commands");
      const check=commands.checkAdmission.bind(commands);
      let served, refused;
      commands.checkAdmission=(transport)=>{
        commands.checkAdmission=check;
        refused=transport.pid;
        throw new Error("admission refused");
      };
      // The embedder takes the refused transport the moment the page publishes it.
      const transports=Reflect.get(broker,"transport");
      const publish=Reflect.get(transports,"setTransport").bind(transports);
      transports.setTransport=(pid,transport)=>{
        publish(pid,transport);
        if (pid===refused&&!served) served=service.transportFor(pid);
      };
      await runtime.run("/usr/bin/cat",["/hello"]).catch(()=>{});
      assert.ok(served,"the refused transport was published");
      // The attach settles after the refusal and adds its lane to the served transport.
      const deadline=Date.now()+15_000;
      while (!served.data?.filesystem&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,5));
      await runtime.filesystem.drain();
      const lane=served.data?.filesystem?.sab;
      assert.ok(lane,"the attach added a lane to the served transport");
      assert.equal(values.get(lane)?.state,"live");
      await runtime.dispose();
    `,
    ),
  )
}, 30_000)

test("a refused spawn's lane returns once its transport drops when nothing handed it out", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const runtime=createRuntime({sharedMemory:platform});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
    await runtime.filesystem.writeFile("/hello","hello");
    // The page refuses every spawned child before its filesystem attach settles, so the refusal
    // publishes each child's transport first. Nothing hands a transport out.
    const broker=(await commandOwners.get(runtime)()).broker;
    Reflect.get(broker,"options").onError=()=>{};
    Reflect.get(Reflect.get(broker,"transport"),"options").beforeAdmit=()=>{throw new Error("admission refused")};
    const lanes=()=>Array.from(Reflect.get(ledger,"holders").values()).filter((holder)=>holder.label==="filesystem-root").length;
    ${settled}
    const counts=[];
    for (let run=0;run<5;run++) {
      await runtime.run("/usr/bin/cat",["/hello"]).catch(()=>{});
      ${settled}
      counts.push(lanes());
    }
    // Each refused child's lane returns once its transport drops: the charges do not grow.
    const deadline=Date.now()+15_000;
    while (lanes()>counts[0]&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,5));
    assert.ok(lanes()<=counts[0],JSON.stringify(counts.concat(lanes())));
    assert.equal(Reflect.get(broker,"options").processesPrivate?.(),true);
    await runtime.dispose();
  `)
}, 30_000)

test("an embedder launch that throws keeps the lane it was handed", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
      lane=Reflect.get(commandBroker,"transport").get(context.pid).data.filesystem.sab;
      return processes.launchWorker(context,{
        worker:()=>{throw new Error("no Worker")},
        request:{module:context.module,args:context.request.argv,env:context.request.env},
      });
    };
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
    await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})],{launcher});
    await runtime.run("/usr/bin/cat",[]).catch(()=>{});
    ${settled}
    assert.ok(lane);
    assert.ok(errors.some((error)=>String(error).includes("no Worker")));
    assert.equal(Reflect.get(ledger,"values").get(lane)?.state,"live");
    await runtime.dispose();
  `)
})

test("a supervisor record's observation carries no filesystem lane", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("a command root whose adoption fails after admission keeps its lane while its transport is served", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
    ${settled}
    // The partial adoption left the root's transport, lane included, where transportFor serves it.
    const lane=Reflect.get(commandBroker,"transport").get(root)?.data.filesystem.sab;
    assert.ok(lane);
    const values=Reflect.get(ledger,"values");
    assert.equal(values.get(lane)?.state,"live");
    await runtime.dispose();
    assert.notEqual(values.get(lane)?.state,"live");
  `)
})

test("a command root whose admission fails returns its private lane", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
})

test("a command whose request area is denied fails its run and installs nothing", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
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
  `)
}, 30_000)

for (const pastDisposal of [false, true])
  test(`a non-group guest whose terminate returns without exit proof keeps its charges ${pastDisposal ? "past runtime disposal" : "until exit is proven"}`, () => {
    const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
    runScript(`
      import assert from "node:assert/strict";
      const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
      const {ReadyWorkerPool}=await import(${url("../browser/process-broker/worker-pool.ts")});
      const {commandOwners}=await import(${url("../browser/command-owner.ts")});
      const {createRuntime}=await import(${url("../runtime.ts")});
      const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
      const {wasiCat}=await import(${url("./fixtures/wasi-cat.ts")});
      const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
      const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
      globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
      const values=Reflect.get(ledger,"values");
      const holders=Reflect.get(ledger,"holders");
      const charged=(sab)=>holders.has(values.get(sab)?.id);
      let guestWorker;
      let guestRequest;
      let terminateCalls=0;
      const take=ReadyWorkerPool.prototype.take;
      ReadyWorkerPool.prototype.take=function(source){
        const worker=take.call(this,source);
        const post=worker.postMessage.bind(worker);
        worker.postMessage=(message,transfer)=>{
          const req=Array.isArray(message)?message[0]:message;
          guestRequest=req;
          return post(message,transfer);
        };
        worker.terminate=()=>{ terminateCalls++; };
        guestWorker=worker;
        return worker;
      };
      const runtime=createRuntime({sharedMemory:platform});
      try {
        await installPrograms(runtime,[defineProgramPackage({name:"cat",programs:[{path:"/usr/bin/cat",source:async()=>wasiCat()}]})]);
        await runtime.filesystem.writeFile("/hello","hello");
        const broker=(await commandOwners.get(runtime)()).broker;
        const owner=Reflect.get(Reflect.get(broker,"owners"),"host");
        let rootBuffers;
        const retire=broker.retireCommandRoot.bind(broker);
        broker.retireCommandRoot=(root)=>{
          rootBuffers=[root.directory,root.commandTransfer,root.data.pipeRegistry.buffer];
          return retire(root);
        };
        const result=await runtime.run("/usr/bin/cat",["/hello"]);
        assert.deepEqual(result.exit,{kind:"exited",code:0,status:0});
        assert.ok(guestWorker&&guestRequest&&rootBuffers);
        assert.equal(terminateCalls,1);
        const fsLane=guestRequest.filesystem.sab;
        const ownerLane=guestRequest.processOwner.lane;
        const ownerBody=guestRequest.processOwner.body;
        const controlState=guestRequest.controlGrant.state;
        // Forged untrusted close event cannot prove exit.
        guestWorker.dispatchEvent(new Event("close"));
        while (Reflect.get(owner,"releasing").size) await new Promise((resolve)=>setTimeout(resolve,5));
        await runtime.filesystem.drain();
        for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
        const guestMemoryHolders=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-memory").length;
        const guestControlHolders=()=>runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-control").length;
        assert.equal(charged(fsLane),true,"filesystem lane stays charged before exit proof");
        assert.equal(charged(ownerLane),true,"owner lane stays charged before exit proof");
        assert.equal(charged(ownerBody),true,"owner body stays charged before exit proof");
        assert.equal(charged(controlState),true,"control grant state stays charged before exit proof");
        assert.equal(guestMemoryHolders(),1,"guest memory stays charged before exit proof");
        assert.equal(guestControlHolders(),1,"control quota stays charged before exit proof");
        for (const buffer of rootBuffers)
          assert.equal(charged(buffer),true,"command root buffer stays charged before exit proof");
        if (${pastDisposal}) {
          await runtime.dispose();
          for (let turn=0;turn<20;turn++) await new Promise((resolve)=>setTimeout(resolve,0));
          assert.equal(charged(fsLane),true,"filesystem lane stays charged across disposal");
          assert.equal(charged(ownerLane),true,"owner lane stays charged across disposal");
          assert.equal(charged(ownerBody),true,"owner body stays charged across disposal");
          assert.equal(charged(controlState),true,"control grant state stays charged across disposal");
          assert.equal(guestMemoryHolders(),1,"guest memory stays charged across disposal");
          assert.equal(guestControlHolders(),1,"control quota stays charged across disposal");
          for (const buffer of rootBuffers)
            assert.equal(charged(buffer),true,"command root buffer stays charged across disposal");
        }
        const all=[fsLane,ownerLane,ownerBody,controlState,...rootBuffers];
        Worker.prototype.terminate.call(guestWorker);
        const deadline=Date.now()+5000;
        while ((all.some(charged)||guestMemoryHolders()>0||guestControlHolders()>0)&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,5));
        assert.equal(all.filter(charged).length,0,"every buffer refunds once exit is proven");
        assert.equal(guestMemoryHolders(),0,"guest memory refunds once exit is proven");
        assert.equal(guestControlHolders(),0,"control quota refunds once exit is proven");
      } finally {
        if (guestWorker) Worker.prototype.terminate.call(guestWorker);
        await runtime.dispose().catch(()=>{});
      }
      process.exit(0);
    `)
  }, 30_000)

test("runtime.dispose settles without hanging while exec waits on an unproven worker exit", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)
  runScript(`
    import assert from "node:assert/strict";
    const {SharedMemoryLedger,declareSharedMemoryPlatform,bytes}=await import(${url("../memory/reservations.ts")});
    const {declareModuleMemory}=await import(${url("../memory/declarations.ts")});
    const {ReadyWorkerPool}=await import(${url("../browser/process-broker/worker-pool.ts")});
    const {DescriptorTable}=await import(${url("../core/descriptors.ts")});
    const {WorkerProcessClient,ownerAttachmentPort}=await import(${url("../proc/worker-client.ts")});
    const {publishHostSpawn}=await import(${url("../proc/owner/host-spawn.ts")});
    const {readExecCompletion}=await import(${url("../proc/exec.ts")});
    const {PipePublicationRegistry}=await import(${url("../proc/pipes.ts")});
    const {WorkerPipeHost}=await import(${url("../proc/worker-pipes.ts")});
    const {createRuntime}=await import(${url("../runtime.ts")});
    const {defineProgramPackage,installPrograms}=await import(${url("../programs/index.ts")});
    const {commandOwners}=await import(${url("../browser/command-owner.ts")});
    const {attachOwner}=await import(${url("./owner-page-helpers.ts")});
    const platform=declareSharedMemoryPlatform({kind:"bounded",budgetBytes:bytes(64*1024**3),counts:{fixedBuffer:true,sharedMemory:true,privateMemory:true}});
    const ledger=new SharedMemoryLedger(platform,undefined,()=>({register(){}}));
    globalThis[Symbol.for("waffle.shared-memory.ledger")]=ledger;
    const moduleBytes=new Uint8Array([0,97,115,109,1,0,0,0,5,4,1,1,1,1]);
    const mod=new WebAssembly.Module(moduleBytes);
    declareModuleMemory(mod,moduleBytes);
    let guestWorker;
    let guestTerminated=false;
    let deliverGuestClose;
    const take=ReadyWorkerPool.prototype.take;
    ReadyWorkerPool.prototype.take=function(source){
      if (String(source).includes("exec-dispose-probe")) {
        const closeListeners=new Set();
        const fake={
          onmessage:null,
          onerror:null,
          request:null,
          addEventListener(type,listener){ if(type==="close") closeListeners.add(listener); },
          removeEventListener(type,listener){ if(type==="close") closeListeners.delete(listener); },
          postMessage(message){ this.request=Array.isArray(message)?message[0]:message; },
          terminate(){ guestTerminated=true; },
        };
        deliverGuestClose=()=>{ for(const listener of Array.from(closeListeners)) listener({isTrusted:true}); };
        guestWorker=fake;
        return fake;
      }
      return take.call(this,source);
    };
    const runtime=createRuntime({sharedMemory:platform});
    try {
      await runtime.filesystem.ready();
      const broker=(await commandOwners.get(runtime)()).broker;
      const supervisor=await broker.ready();
      let successorRan=false;
      await installPrograms(runtime,[defineProgramPackage({name:"probe",programs:[
        {
          path:"/usr/bin/source",
          source:async()=>moduleBytes,
          launch:(context)=>broker.launchWorker(context,{
            worker:"http://localhost/exec-dispose-probe.ts",
            request:{module:context.module,args:context.request.argv,env:context.request.env},
          }),
        },
        {
          path:"/usr/bin/target",
          source:async()=>moduleBytes,
          launch:()=>{ successorRan=true; return {terminate(){}}; },
        },
      ]})]);
      const {createWorkerProcessTransport,workerProcessState}=await import(${url("../proc/worker-client.ts")});
      const reservations=Reflect.get(broker,"options").reservations;
      const root=createWorkerProcessTransport({identity:Reflect.get(broker,"options").identities.buffer,capacity:16});
      const pipeRegistry=new PipePublicationRegistry({
        wake:workerProcessState(root).wake,
        allocate:(initial,maximum)=>reservations.buffer("pipe-registry",{kind:"growable-buffer",initial,maximum:bytes(maximum)}),
      });
      pipeRegistry.registerProcess(root.pid);
      const pipes=new WorkerPipeHost({
        transport:root,
        registry:pipeRegistry,
        notice:(handle)=>ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
      });
      root.data={filesystem:runtime.filesystem.createIdentity(),pipeRegistry:pipes.registry.handle()};
      const notices=[];
      const parent=new WorkerProcessClient({
        transport:root,
        descriptors:new DescriptorTable(),
        codec:pipes.codec(),
        postMessage:(message)=>notices.push(message),
        registerRevocation:()=>()=>{},
      });
      const flush=async(sender)=>{ for(const message of notices.splice(0)) await broker.runtimeMessage(message,sender); };
      await broker.adoptRuntimeRoot(root,{memory:[]});
      const baselineControls=runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-control").length;
      attachOwner(broker,parent);
      const pid=await publishHostSpawn(parent,root.pid,{executable:"/usr/bin/source",argv:["/usr/bin/source"],env:{},cwd:"/",job:-1,fds:[]});
      await flush(root.pid);
      await broker.admitted(pid);
      await supervisor.start(pid);
      supervisor.started(pid);
      assert.ok(guestWorker?.request);
      const childClient=new WorkerProcessClient({
        transport:guestWorker.request.runtimeProcess,
        descriptors:new DescriptorTable(),
        codec:{export(){throw new Error("unused");},import(){throw new Error("unused");},discard(){}},
        postMessage:(message)=>notices.push(message),
        registerRevocation:()=>()=>{},
        prepareExec:()=>({data:{}}),
      });
      const completion=childClient.exec(pid,{executable:"/usr/bin/target",argv:["/usr/bin/target"],env:{},cwd:"/",fds:[]});
      await flush(pid);
      const deadline=Date.now()+5000;
      while (readExecCompletion(completion)===null&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,5));
      assert.equal(readExecCompletion(completion)?.result,0);
      guestWorker.onmessage?.({data:{type:"replaced"}});
      while (!guestTerminated&&Date.now()<deadline) await new Promise((resolve)=>setTimeout(resolve,5));
      assert.equal(guestTerminated,true);
      // Dispose the runtime while exec is waiting on the outgoing Worker's exit proof.
      await runtime.dispose();
      assert.equal(successorRan,false);
      assert.equal(runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-memory"&&holder.declaredBytes>0).length,1);
      assert.equal(runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-control").length,baselineControls+1);
      // Late exit proof after runtime disposal still refunds the guest's reservations.
      deliverGuestClose();
      assert.equal(runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-memory"&&holder.declaredBytes>0).length,0);
      assert.equal(runtime.sharedMemory.snapshot().holders.filter((holder)=>holder.label==="guest-control").length,baselineControls);
    } finally {
      await runtime.dispose().catch(()=>{});
    }
    process.exit(0);
  `)
}, 30_000)
