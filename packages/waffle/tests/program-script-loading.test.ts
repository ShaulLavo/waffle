import { afterEach, expect, test } from "bun:test";
import {
  createGitPackage,
  GitProgramConflictError,
  installGitProgram,
} from "../../git/src/program.js";
import { createRuntime, type Runtime, type GuestLauncher } from "../index.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FilesystemClient } from "../fs/client.js";
import { FilesystemClient as PackageFilesystemClient } from "@waffle-os/runtime/fs/client";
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
  // No leftover staging files in /usr/bin.
  const remaining = await owner.filesystem.listFiles("/usr/bin");
  expect(remaining.filter((file) => file.includes(".git-install-"))).toEqual([]);
});

test("installGitProgram never chmods or owns a concurrent replacement and conditions adoption on verified revision", async () => {
  const { owner } = await create();
  const source = "console.log('git-cli');\n";
  const expected = `#!/bin/interpreter\n${source}`;
  const decoder = new TextDecoder();
  const originalAsyncCall = PackageFilesystemClient.prototype.asyncCall;

  // Case 1: Concurrent writer replaces /usr/bin/git right after atomic link publishes the staged file.
  // Because mode 0755 and owned ino come from the private staged handle before link (never re-resolved),
  // the replacement keeps mode 0600 and survives dispose().
  let interceptedLink = false;
  PackageFilesystemClient.prototype.asyncCall = async function (
    this: PackageFilesystemClient,
    operation: string,
    args?: unknown[],
    data?: Uint8Array,
  ) {
    const result = await originalAsyncCall.call(this, operation, args, data);
    if (!interceptedLink && operation === "link") {
      interceptedLink = true;
      await owner.filesystem.remove("/usr/bin/git");
      await owner.filesystem.writeFile("/usr/bin/git", "caller replacement\n");
    }
    return result;
  };
  let fresh: Awaited<ReturnType<typeof installGitProgram>> | undefined;
  try {
    fresh = await installGitProgram(owner, {
      source,
      interpreter: "/bin/interpreter",
      path: "/usr/bin/git",
    });
  } finally {
    PackageFilesystemClient.prototype.asyncCall = originalAsyncCall;
  }
  expect(interceptedLink).toBe(true);
  expect(await statMode(owner, "/usr/bin/git")).toBe(0o600);
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git"))!)).toBe(
    "caller replacement\n",
  );
  await fresh!.dispose();
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git"))!)).toBe(
    "caller replacement\n",
  );
  expect(
    (await owner.filesystem.listFiles("/usr/bin")).filter((f) => f.includes(".git-install-")),
  ).toEqual([]);

  // Case 2: Concurrent writer creates /usr/bin/git-race with different bytes before atomic link runs.
  // link sees EEXIST, falls back to adoption, rejects with GitProgramConflictError, keeps mode 0600,
  // and cleans up the staging file.
  let interceptedPreLink = false;
  PackageFilesystemClient.prototype.asyncCall = async function (
    this: PackageFilesystemClient,
    operation: string,
    args?: unknown[],
    data?: Uint8Array,
  ) {
    if (!interceptedPreLink && operation === "link") {
      interceptedPreLink = true;
      await owner.filesystem.writeFile("/usr/bin/git-race", "raced creator\n");
    }
    return originalAsyncCall.call(this, operation, args, data);
  };
  try {
    expect(
      await rejects(
        installGitProgram(owner, {
          source,
          interpreter: "/bin/interpreter",
          path: "/usr/bin/git-race",
        }),
      ),
    ).toBeInstanceOf(GitProgramConflictError);
  } finally {
    PackageFilesystemClient.prototype.asyncCall = originalAsyncCall;
  }
  expect(interceptedPreLink).toBe(true);
  expect(await statMode(owner, "/usr/bin/git-race")).toBe(0o600);
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git-race"))!)).toBe(
    "raced creator\n",
  );
  expect(
    (await owner.filesystem.listFiles("/usr/bin")).filter((f) => f.includes(".git-install-")),
  ).toEqual([]);

  // Case 3: Pre-K1 identical 0600 script is mutated in-place AFTER read verification and BEFORE
  // conditional setModeIfVersion runs. setModeIfVersion rejects with EAGAIN without chmodding,
  // retry sees the mutated bytes, rejects with GitProgramConflictError, and leaves mode 0600 intact.
  await owner.filesystem.writeFile("/usr/bin/git-adopt-race", expected);
  expect(await statMode(owner, "/usr/bin/git-adopt-race")).toBe(0o600);
  let interceptedAdoptSetMode = false;
  PackageFilesystemClient.prototype.asyncCall = async function (
    this: PackageFilesystemClient,
    operation: string,
    args?: unknown[],
    data?: Uint8Array,
  ) {
    if (!interceptedAdoptSetMode && operation === "setModeIfVersion") {
      interceptedAdoptSetMode = true;
      await owner.filesystem.writeFile("/usr/bin/git-adopt-race", "mutated payload\n");
    }
    return originalAsyncCall.call(this, operation, args, data);
  };
  try {
    expect(
      await rejects(
        installGitProgram(owner, {
          source,
          interpreter: "/bin/interpreter",
          path: "/usr/bin/git-adopt-race",
        }),
      ),
    ).toBeInstanceOf(GitProgramConflictError);
  } finally {
    PackageFilesystemClient.prototype.asyncCall = originalAsyncCall;
  }
  expect(interceptedAdoptSetMode).toBe(true);
  expect(await statMode(owner, "/usr/bin/git-adopt-race")).toBe(0o600);
  expect(decoder.decode((await owner.filesystem.readFile("/usr/bin/git-adopt-race"))!)).toBe(
    "mutated payload\n",
  );
});
