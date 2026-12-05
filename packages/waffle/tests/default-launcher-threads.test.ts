import { afterEach, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { createRuntime, type Runtime } from "../index.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { guestModule, wait32 } from "./threads-guest-module.js";

const refused = { kind: "start-failed", code: 8, error: "ENOEXEC", status: null } as const;
const threaded = () =>
  guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    initial: wait32(0),
  });
const threadedPackage = defineProgramPackage({
  name: "threaded",
  programs: [
    { path: "/bin/threaded", source: async () => threaded() },
    {
      path: "/bin/threaded-script",
      script: { interpreter: "/bin/threaded", source: async () => "script payload\n" },
    },
  ],
});

let runtime: Runtime | undefined;
let tables: DescriptorTable[] = [];
afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  for (const table of tables) table.dispose();
  tables = [];
});

test("the default Preview 1 launcher's admission refuses a threaded image with ENOEXEC", async () => {
  runtime = createRuntime();
  const source = threaded();
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "threaded",
      programs: [{ path: "/bin/threaded", source: async () => source }],
    }),
  ]);
  const { exit } = await runtime.spawn("/bin/threaded", []).result;
  expect(exit).toEqual(refused);
});

test("a package script without a hook gets its built-in interpreter's refusal", async () => {
  runtime = createRuntime();
  await runtime.programs.onDemand(threadedPackage);
  // Scripts run through a guest parent's exec path, as a shell runs them.
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/bin/threaded", ["threaded"])).toEqual(refused);
  expect(await shell.exec("/bin/threaded-script", ["threaded-script"])).toEqual(refused);
});

test("preloading a threaded image only prepares it; execution admission refuses it", async () => {
  runtime = createRuntime();
  await runtime.programs.onDemand(threadedPackage);
  await runtime.programs.preload("/bin/threaded");
  expect(runtime.programs.get("/bin/threaded")?.state.kind).toBe("loaded");
  const { exit } = await runtime.spawn("/bin/threaded", []).result;
  expect(exit).toEqual(refused);
  expect(runtime.programs.get("/bin/threaded")?.state.kind).toBe("loaded");
});
