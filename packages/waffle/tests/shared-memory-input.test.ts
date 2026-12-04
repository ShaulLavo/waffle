import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { RuntimeOptions } from "../runtime.js";
import type { SharedMemoryDeclaration, SharedMemorySnapshot } from "../memory/index.js";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("explicit input types accept issued application declarations only", () => {
  // Type control, checked by tsc: default provenance is never an explicit declaration.
  const inputs = (
    snapshot: SharedMemorySnapshot,
    declared: SharedMemoryDeclaration,
  ): readonly RuntimeOptions[] => [
    // @ts-expect-error A snapshot platform may carry default provenance.
    { sharedMemory: snapshot.platform },
    // @ts-expect-error Null is not omission.
    { sharedMemory: null },
    // @ts-expect-error An unissued literal is not a declaration.
    { sharedMemory: { kind: "unbounded", source: "default" } },
    { sharedMemory: declared },
    { sharedMemory: undefined },
    {},
  ];
  expect(inputs).toBeFunction();
});

test("only omission selects the default; recovered, null and foreign inputs are refused", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `
    import assert from "node:assert/strict";
    import {createRuntime} from ${url("../runtime.ts")};
    import {declareSharedMemoryPlatform} from ${url("../memory/index.ts")};
    // Only Web Locks detection (the filesystem Worker's exit watch) may look, and finds none.
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: new Proxy({}, {
        get(_, key) {
          if (key === "locks") return undefined;
          throw new Error("shared-memory selection read navigator");
        },
      }),
    });
    globalThis.Worker=class {
      onmessage;
      onerror;
      postMessage(message){
        const result=message.type==="init"?{value:{},mounts:[]}:undefined;
        queueMicrotask(()=>this.onmessage?.({data:{id:message.id,ok:true,result}}));
      }
      terminate(){}
    };
    const workers={fs:"fixture"};
    const omitted=createRuntime({workers});
    const recovered=omitted.sharedMemory.snapshot().platform;
    assert.deepEqual(recovered,{kind:"unbounded",source:"default"});
    assert(Object.isFrozen(recovered));
    await omitted.dispose();
    const before=omitted.sharedMemory.snapshot();
    const explicit=declareSharedMemoryPlatform({kind:"unbounded"});
    const refused=[recovered,null,{...explicit},{kind:"unbounded",source:"application"},{kind:"unbounded",source:"default"}];
    for (const sharedMemory of refused)
      assert.throws(()=>createRuntime({sharedMemory,workers}),TypeError);
    let reentered=false;
    assert.throws(()=>createRuntime({workers,get sharedMemory(){
      assert.throws(()=>createRuntime({workers}),/live page runtime/);
      reentered=true;
      return recovered;
    }}),TypeError);
    assert(reentered);
    assert.deepEqual(omitted.sharedMemory.snapshot(),before);
    const application=createRuntime({sharedMemory:explicit,workers});
    assert.equal(application.sharedMemory.snapshot().platform,explicit);
    assert.equal(application.sharedMemory.snapshot().platform.source,"application");
    await application.dispose();
    const again=createRuntime({sharedMemory:undefined,workers});
    assert.equal(again.sharedMemory.snapshot().platform,recovered);
    await again.dispose();
  `;
  const result = spawnSync(process.execPath, ["--eval", source], {
    encoding: "utf8",
    timeout: CHILD_LIMIT_MS,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
