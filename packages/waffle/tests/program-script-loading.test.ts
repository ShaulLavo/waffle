import { afterEach, expect, test } from "bun:test";
import {
  createGitPackage,
  GitProgramConflictError,
  installGitProgram,
} from "../../git/src/program.js";
import { createRuntime, type Runtime, type GuestLauncher } from "../index.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FilesystemClient } from "../fs/client.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

let runtime: Runtime | undefined;
let tables: DescriptorTable[] = [];
let release = () => {};
afterEach(async () => {
  release();
  await runtime?.dispose();
  runtime = undefined;
  for (const table of tables) table.dispose();
  tables = [];
});
async function create(launcher?: GuestLauncher) {
  const owner = createRuntime({
    programs: { launcher },
    filesystem: { mode: "memory", workerURL: new URL("../browser/fs-worker.ts", import.meta.url) },
  });
  runtime = owner;
  let loads = 0;
  await owner.programs.onDemand({
    name: "explicit-interpreter",
    programs: [
      {
        path: "/bin/interpreter",
        source: async () => {
          loads++;
          return wasiCat();
        },
      },
    ],
  });
  return { owner, loads: () => loads };
}
async function rejects(pending: Promise<unknown>) {
  return pending.then(
    () => {
      throw new Error("expected rejection");
    },
    (error: unknown) => error,
  );
}

test("script preload and aliases prepare once and use the existing interpreter adapter", async () => {
  const { owner, loads } = await create();
  let prepares = 0;
  const git = createGitPackage({
    interpreter: "/bin/interpreter",
    source: async () => {
      prepares++;
      return "script payload\n";
    },
  });
  await owner.programs.onDemand(git);
  const shell = await createProgramShell(owner, tables);
  expect(await shell.access("/bin/git")).toBe(0);
  expect(prepares).toBe(0);
  expect(loads()).toBe(0);
  await Promise.all([owner.programs.preload("git"), owner.programs.preload("/bin/git")]);
  expect(owner.programs.get("git")?.state.kind).toBe("loaded");
  expect(loads()).toBe(1);
  const exits = await Promise.all([
    shell.exec("/usr/bin/git", ["git"]),
    shell.exec("/bin/git", ["git"]),
  ]);
  expect(exits).toMatchObject([
    { kind: "exited", code: 0 },
    { kind: "exited", code: 0 },
  ]);
  expect(shell.output.join("")).toBe("#!/bin/interpreter\nscript payload\n".repeat(2));
  expect(prepares).toBe(1);
  await owner.programs.get("git")!.remove();
  expect(await owner.filesystem.lookup("/usr/bin/git")).toBeUndefined();
  expect(await owner.filesystem.lookup("/bin/git")).toBeUndefined();
  expect(await shell.access("/bin/interpreter")).toBe(0);
});

test("removing a script during preparation waits and never recreates a marker", async () => {
  const { owner, loads } = await create();
  const gate = new Promise<void>((yes) => {
    release = yes;
  });
  let preparing = false;
  const git = createGitPackage({
    interpreter: "/bin/interpreter",
    source: async () => {
      preparing = true;
      await gate;
      return "script payload";
    },
  });
  await owner.programs.onDemand(git);
  const loading = rejects(owner.programs.preload("git"));
  while (!preparing) await Bun.sleep(1);
  const removal = owner.programs.get("git")!.remove();
  release();
  expect(await loading).toBeInstanceOf(Error);
  await removal;
  expect(await owner.filesystem.lookup("/bin/git")).toBeUndefined();
  expect(loads()).toBe(0);
});

test("script preparation rejects a replaced marker and preserves the writer's file", async () => {
  const { owner } = await create();
  const git = createGitPackage({
    interpreter: "/bin/interpreter",
    source: async () => "script payload",
  });
  await owner.programs.onDemand(git);
  await owner.filesystem.writeFile("/usr/bin/git", "user data");
  expect(await rejects(owner.programs.preload("git"))).toBeInstanceOf(Error);
  await owner.programs.get("git")!.remove();
  expect(new TextDecoder().decode(await owner.filesystem.readFile("/usr/bin/git"))).toBe(
    "user data",
  );
});

test("declared script chains retain all package lifetimes and complete every load state", async () => {
  let argv: readonly string[] = [];
  const { owner } = await create((context) => {
    argv = context.request.argv.slice();
    expect(context.module).toBeInstanceOf(WebAssembly.Module);
    context.started();
    context.exit(0);
    return { terminate() {} };
  });
  const inner = {
    name: "inner",
    programs: [
      {
        path: "/bin/inner",
        script: { interpreter: "/bin/interpreter", source: async () => "inner script\n" },
      },
    ],
  };
  const git = createGitPackage({ interpreter: "/bin/inner", source: async () => "outer script\n" });
  await owner.programs.onDemand(inner, git);
  await owner.programs.preload("git");
  expect(owner.programs.get("inner")?.state.kind).toBe("loaded");
  expect(owner.programs.get("git")?.state.kind).toBe("loaded");
  const shell = await createProgramShell(owner, tables);
  expect(await shell.exec("/bin/git", ["git"])).toMatchObject({ kind: "exited", code: 0 });
  expect(argv).toEqual(["/bin/interpreter", "/bin/inner", "/bin/git"]);
  await owner.programs.get("inner")!.remove();
  await owner.programs.get("git")!.remove();
});

test("an outer script preparation failure retires already prepared interpreter-script activity", async () => {
  const { owner } = await create();
  const inner = {
    name: "inner",
    programs: [
      {
        path: "/bin/inner",
        script: { interpreter: "/bin/interpreter", source: async () => "inner script\n" },
      },
    ],
  };
  const git = createGitPackage({
    interpreter: "/bin/inner",
    source: async () => {
      throw new Error("outer source failed");
    },
  });
  await owner.programs.onDemand(inner, git);
  expect(await rejects(owner.programs.preload("git"))).toBeInstanceOf(Error);
  expect(owner.programs.get("inner")?.state.kind).toBe("error");
  await owner.programs.get("inner")!.remove();
  await owner.programs.get("git")!.remove();
});

async function statMode(owner: Runtime, path: string): Promise<number | undefined> {
  await owner.filesystem.resolvePath("/");
  const client = new FilesystemClient(owner.filesystem.fork());
  try {
    const root = (await client.asyncCall("preopen", ["/"])) as number;
    const resolved = (await client.asyncCall("resolve", [root, path.slice(1), false])) as
      | { node?: number }
      | number;
    if (typeof resolved === "number" || resolved.node === undefined) return undefined;
    const stat = (await client.asyncCall("stat", [resolved.node])) as { mode?: number };
    return stat.mode;
  } finally {
    client.dispose();
  }
}

test("installGitProgram publishes executable mode on fresh install and upgrades identical pre-K1 scripts", async () => {
  const { owner } = await create();
  const shell = await createProgramShell(owner, tables);
  const source = "console.log('git-cli');\n";

  // Fresh install publishes 0o755, passes X_OK, runs through interpreter, and disposes cleanly.
  const fresh = await installGitProgram(owner, {
    source,
    interpreter: "/bin/interpreter",
    path: "/usr/bin/git",
  });
  expect(await statMode(owner, "/usr/bin/git")).toBe(0o755);
  expect(await shell.access("/usr/bin/git")).toBe(0);
  expect(await shell.exec("/usr/bin/git", ["git"])).toMatchObject({ kind: "exited", code: 0 });
  expect(shell.output.join("")).toBe(`#!/bin/interpreter\n${source}`);
  await fresh.dispose();
  expect(await owner.filesystem.lookup("/usr/bin/git")).toBeUndefined();

  // Existing identical pre-K1 0o600 script is rejected before install, upgraded to executable
  // without taking deletion ownership, executes, and survives dispose().
  await owner.filesystem.writeFile("/usr/bin/git", `#!/bin/interpreter\n${source}`);
  expect(await statMode(owner, "/usr/bin/git")).toBe(0o600);
  expect(await shell.access("/usr/bin/git")).toBe(-2);
  const adopted = await installGitProgram(owner, {
    source,
    interpreter: "/bin/interpreter",
    path: "/usr/bin/git",
  });
  expect(await statMode(owner, "/usr/bin/git")).toBe(0o700);
  expect(await shell.access("/usr/bin/git")).toBe(0);
  shell.output.length = 0;
  expect(await shell.exec("/usr/bin/git", ["git"])).toMatchObject({ kind: "exited", code: 0 });
  expect(shell.output.join("")).toBe(`#!/bin/interpreter\n${source}`);
  await adopted.dispose();
  expect((await owner.filesystem.lookup("/usr/bin/git"))?.kind).toBe("file");

  // Conflicting existing file rejects with GitProgramConflictError without changing mode.
  await owner.filesystem.writeFile("/usr/bin/git-conflict", "other contents\n");
  expect(
    await rejects(
      installGitProgram(owner, {
        source,
        interpreter: "/bin/interpreter",
        path: "/usr/bin/git-conflict",
      }),
    ),
  ).toBeInstanceOf(GitProgramConflictError);
  expect(await statMode(owner, "/usr/bin/git-conflict")).toBe(0o600);
});

async function createSymlinkAt(
  owner: Runtime,
  parentPath: string,
  name: string,
  target: string,
): Promise<void> {
  const client = new FilesystemClient(owner.filesystem.fork());
  try {
    const dir = (await client.asyncCall("preopen", [parentPath])) as number;
    const resolved = await client.asyncCall("resolve", [dir, name, false]);
    expect(await client.asyncCall("symlink", [resolved, target])).toBe(0);
  } finally {
    client.dispose();
  }
}

test("publishFile and identity-conditional remove enforce canonical path, mode, adoption, and disposal", async () => {
  const { owner } = await create();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  // 1. Immutable prepared bytes + required mode (including read-only executable 0555) + parent creation.
  const prepared = encoder.encode("#!/bin/interpreter\npublished payload\n");
  const expectedText = decoder.decode(prepared);
  const pending = owner.filesystem.publishFile("/opt/tools/bin/tool", prepared, { mode: 0o555 });
  // Mutating caller's buffer after queueing must not alter committed contents.
  prepared.fill(0x58);
  const created = await pending;
  expect(created.outcome).toBe("created");
  expect(created.id > 0n).toBe(true);
  expect(created.version >= 0n).toBe(true);
  expect(await statMode(owner, "/opt/tools/bin/tool")).toBe(0o555);
  expect(decoder.decode((await owner.filesystem.readFile("/opt/tools/bin/tool"))!)).toBe(
    expectedText,
  );

  // 2. Exact-byte adoption is a no-op when required owner bits are already present.
  const adoptedNoop = await owner.filesystem.publishFile("/opt/tools/bin/tool", expectedText, {
    mode: 0o555,
    adoptExisting: true,
  });
  expect(adoptedNoop).toEqual({
    outcome: "adopted",
    id: created.id,
    version: created.version,
  });

  // 3. Disposing with a stale version does nothing; exact (id, version) removes the file.
  expect(
    await owner.filesystem.remove("/opt/tools/bin/tool", {
      ifIdentity: { id: created.id, version: created.version + 1n },
    }),
  ).toBe(false);
  expect((await owner.filesystem.lookup("/opt/tools/bin/tool"))?.kind).toBe("file");
  expect(
    await owner.filesystem.remove("/opt/tools/bin/tool", {
      ifIdentity: { id: created.id, version: created.version },
    }),
  ).toBe(true);
  expect(await owner.filesystem.lookup("/opt/tools/bin/tool")).toBeUndefined();

  // 4. Exact-byte adoption upgrades missing owner bits and returns the updated version.
  await owner.filesystem.writeFile("/opt/tools/bin/pre-k1", expectedText);
  expect(await statMode(owner, "/opt/tools/bin/pre-k1")).toBe(0o600);
  const upgraded = await owner.filesystem.publishFile("/opt/tools/bin/pre-k1", expectedText, {
    mode: 0o755,
    adoptExisting: true,
  });
  expect(upgraded.outcome).toBe("adopted");
  expect(await statMode(owner, "/opt/tools/bin/pre-k1")).toBe(0o700);
  const adoptedAgain = await owner.filesystem.publishFile("/opt/tools/bin/pre-k1", expectedText, {
    mode: 0o755,
    adoptExisting: true,
  });
  expect(adoptedAgain).toEqual(upgraded);

  // 5. Canonical resolution rejects symlink parents and symlink destinations.
  await owner.filesystem.mkdirp("/real-dir");
  await createSymlinkAt(owner, "/", "link-dir", "/real-dir");
  expect(
    await rejects(
      owner.filesystem.publishFile("/link-dir/tool", expectedText, {
        mode: 0o755,
        adoptExisting: true,
      }),
    ),
  ).toMatchObject({ errno: 54 });
  await createSymlinkAt(owner, "/real-dir", "link-file", "/opt/tools/bin/pre-k1");
  expect(
    await rejects(
      owner.filesystem.publishFile("/real-dir/link-file", expectedText, {
        mode: 0o755,
        adoptExisting: true,
      }),
    ),
  ).toMatchObject({ errno: 20 });

  // 6. Replacement (even with identical bytes) or in-place modification survives installGitProgram.dispose().
  const source = "console.log('git-cli');\n";
  const scriptText = `#!/bin/interpreter\n${source}`;
  const first = await installGitProgram(owner, {
    source,
    interpreter: "/bin/interpreter",
    path: "/usr/bin/git-replaced",
  });
  await owner.filesystem.remove("/usr/bin/git-replaced");
  await owner.filesystem.writeFile("/usr/bin/git-replaced", scriptText);
  await first.dispose();
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git-replaced"))!)).toBe(
    scriptText,
  );
  expect(await statMode(owner, "/usr/bin/git-replaced")).toBe(0o600);

  const second = await installGitProgram(owner, {
    source,
    interpreter: "/bin/interpreter",
    path: "/usr/bin/git-edited",
  });
  await owner.filesystem.writeFile("/usr/bin/git-edited", "edited by caller\n");
  await second.dispose();
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git-edited"))!)).toBe(
    "edited by caller\n",
  );
});
