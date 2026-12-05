import { afterEach, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { createRuntime, type Runtime } from "../index.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ExecutableFormatError } from "../proc/start-failure.js";
import {
  defineProgramPackage,
  installPrograms,
  type GuestLauncher,
  type PackageProgram,
  type ProgramLaunch,
} from "../programs/index.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { wasiCat } from "./fixtures/wasi-cat.js";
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

/** A custom route that records its use and fails startup the way a refusing route would. */
function recordingRoute(label: string, used: string[]): GuestLauncher {
  return (context) => {
    used.push(label);
    context.startFailed(new ExecutableFormatError(`${label} route`));
    return { terminate: () => {} };
  };
}

test("built-in script dispatch launches the interpreter that admission checked", async () => {
  runtime = createRuntime();
  const owner = runtime;
  const used: string[] = [];
  owner.registerAdapter("admitted", recordingRoute("admitted", used));
  owner.registerAdapter("replacement", recordingRoute("replacement", used));
  const source = threaded();
  let current = owner.registerProgram("/bin/threaded", { adapter: "admitted", source });
  await owner.filesystem.writeFile("/bin/threaded", "registered");
  await owner.programs.onDemand(
    defineProgramPackage({
      name: "script",
      programs: [
        {
          path: "/bin/threaded-script",
          script: {
            interpreter: "/bin/threaded",
            // Admission has already selected the interpreter when the script is prepared.
            source: async () => {
              current();
              current = owner.registerProgram("/bin/threaded", { adapter: "replacement", source });
              return "script payload\n";
            },
          },
        },
      ],
    }),
  );
  const shell = await createProgramShell(owner, tables);
  expect(await shell.exec("/bin/threaded-script", ["threaded-script"])).toEqual(refused);
  expect(used).toEqual(["admitted"]);
});

test("a package script with its own launch hook keeps that route", async () => {
  runtime = createRuntime();
  const used: string[] = [];
  const hook = recordingRoute("hook", used);
  await runtime.programs.onDemand(
    defineProgramPackage({
      name: "threaded-hook",
      programs: [
        { path: "/bin/threaded", source: async () => threaded() },
        {
          path: "/bin/hooked-script",
          launch: (context, service) => hook(context, service),
          script: { interpreter: "/bin/threaded", source: async () => "script payload\n" },
        },
      ],
    }),
  );
  const shell = await createProgramShell(runtime, tables);
  expect(await shell.exec("/bin/hooked-script", ["hooked-script"])).toEqual(refused);
  expect(used).toEqual(["hook"]);
});

const ok = { kind: "exited", code: 0, status: 0 } as const;
/** An ordinary interpreter and a script naming it, with the script's `launch` hook. */
async function hookedScript(owner: Runtime, launch: ProgramLaunch) {
  await owner.programs.onDemand(
    defineProgramPackage({
      name: "hooked",
      programs: [
        { path: "/bin/interpreter", source: async () => wasiCat() },
        {
          path: "/bin/hooked",
          launch,
          script: { interpreter: "/bin/interpreter", source: async () => "script payload\n" },
        },
      ],
    }),
  );
  const shell = await createProgramShell(owner, tables);
  return { exit: await shell.exec("/bin/hooked", ["hooked"]), output: shell.output.join("") };
}

test("a method-style script hook runs with its program as receiver", async () => {
  runtime = createRuntime();
  const seen: string[] = [];
  const { exit, output } = await hookedScript(
    runtime,
    {
      launch(this: PackageProgram, ...[context, service, fallback]: Parameters<ProgramLaunch>) {
        seen.push(this.path);
        return fallback(context, service);
      },
    }.launch,
  );
  expect(exit).toEqual(ok);
  expect(output).toContain("script payload");
  expect(seen).toEqual(["/bin/hooked"]);
});

test("a script hook that builds a fresh context still runs the admitted interpreter", async () => {
  runtime = createRuntime();
  const { exit, output } = await hookedScript(runtime, (context, service, fallback) =>
    // The forwarded context changes the launch, not which registration runs it.
    fallback(
      {
        ...context,
        request: { ...context.request, env: { GREETING: "hi" } },
        interpreter: undefined,
      },
      service,
    ),
  );
  expect(exit).toEqual(ok);
  expect(output).toContain("script payload");
});

test("a standalone registry admits custom module and script registrations without launchers", async () => {
  const registry = new ExecutableRegistry();
  const module = await WebAssembly.compile(wasiCat());
  registry.register("custom-module", { adapter: "custom", module, interruptible: false });
  registry.register("custom-script", {
    adapter: "custom-script",
    script: { interpreter: "custom-module", prepare: async () => {} },
  });
  const checked = await registry.check("custom-script");
  expect(checked).toMatchObject({ adapter: "custom-script", module });
  const resolved = await registry.resolve("custom-script");
  expect(resolved).toMatchObject({ kind: "module", adapter: "custom-script", module });
});
