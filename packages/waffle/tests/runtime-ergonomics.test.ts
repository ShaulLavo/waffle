import { expect, test, setDefaultTimeout } from "bun:test";
import { createRuntime } from "../index.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { wasiCat } from "./fixtures/wasi-cat.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const cat = defineProgramPackage({
  name: "cat",
  programs: [{ path: "/usr/bin/cat", aliases: ["/bin/cat"], source: async () => wasiCat() }],
});

test("the default runtime boots its filesystem and runs installed programs", async () => {
  const runtime = createRuntime();
  try {
    await runtime.filesystem.ready();
    expect(runtime.filesystem.vfs.storage).toBe("memory");
    expect(runtime.filesystem.state.lockGrantedAt).toBeUndefined();
    await runtime.filesystem.writeFile("/hello", "héllo");
    expect(await runtime.filesystem.readText("/hello")).toBe("héllo");
    expect(await runtime.filesystem.readText("/missing")).toBeUndefined();
    const installation = await installPrograms(runtime, [cat]);
    expect(runtime.programs.path).toEqual(["/usr/bin", "/bin"]);
    const remove = runtime.registerProgram("/opt/bin/other", {
      command: { load: async () => async () => 0 },
    });
    expect(runtime.programs.path).toEqual(["/usr/bin", "/bin", "/opt/bin"]);
    remove();
    const args = ["/hello"];
    const command = runtime.spawn("/bin/cat", args);
    args[0] = "/missing";
    const result = await command.result;
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 });
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("héllo");
    expect((await runtime.run("/usr/bin/cat", ["/hello"])).exit).toEqual(result.exit);
    await installation.dispose();
    expect(runtime.programs.path).toEqual([]);
  } finally {
    await runtime.dispose();
  }
});

test("a command can be killed before process activation and cleanup runs with no routes", async () => {
  let stopped = 0;
  const runtime = createRuntime({
    processHost() {
      throw Error("activated processes");
    },
  });
  const release = runtime.onDispose(() => {
    throw new Error("unregistered cleanup");
  });
  release();
  runtime.onDispose(async () => {
    await Promise.resolve();
    stopped++;
  });
  try {
    const command = runtime.spawn("/never");
    expect(await command.kill()).toMatchObject({ exit: null, stopRequested: "kill" });
  } finally {
    await runtime.dispose();
  }
  await runtime.dispose();
  expect(stopped).toBe(1);
});

test("canceling one filesystem readiness wait leaves others active", async () => {
  const runtime = createRuntime();
  try {
    const controller = new AbortController();
    const cancelled = runtime.filesystem.ready(controller.signal);
    const ready = runtime.filesystem.ready();
    const reason = new Error("cancel readiness");
    controller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    await ready;
    expect(runtime.filesystem.state.status).toBe("ready");
  } finally {
    await runtime.dispose();
  }
});
