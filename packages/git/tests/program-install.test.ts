import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "bun:test";

const verifyScript = `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRuntime } from "@waffle-os/runtime";
import { DescriptorTable } from "@waffle-os/runtime/core/descriptors";
import { FilesystemClient } from "@waffle-os/runtime/fs/client";
import { createRuntimeTerminalCodec } from "@waffle-os/runtime/browser/runtime-terminals";
import { createWorkerPipeCodec } from "@waffle-os/runtime/proc/worker-pipes";
import { createWorkerProcessTransport, WorkerProcessClient } from "@waffle-os/runtime/proc/worker-client";
import { GitProgramConflictError, GIT_CLI_URL, installGitProgram } from "@waffle-os/git/program";

// Real Preview 1 cat binary passed via argv[1]: opens the script path and writes its bytes to stdout.
const catWasm = await readFile(new URL("./cat.wasm", import.meta.url));
const fsWorkerUrl = new URL("./node_modules/@waffle-os/runtime/browser/fs-worker.ts", import.meta.url);

async function statMode(runtime, path) {
  await runtime.filesystem.resolvePath("/");
  const client = new FilesystemClient(runtime.filesystem.fork());
  try {
    const root = await client.asyncCall("preopen", ["/"]);
    const resolved = await client.asyncCall("resolve", [root, path.slice(1), false]);
    if (typeof resolved === "number" || resolved.node === undefined) return undefined;
    const stat = await client.asyncCall("stat", [resolved.node]);
    return stat.mode;
  } finally {
    client.dispose();
  }
}

async function setMode(runtime, path, mode) {
  await runtime.filesystem.resolvePath("/");
  const client = new FilesystemClient(runtime.filesystem.fork());
  try {
    const root = await client.asyncCall("preopen", ["/"]);
    const resolved = await client.asyncCall("resolve", [root, path.slice(1), false]);
    if (typeof resolved === "number" || resolved.node === undefined)
      throw new Error("resolve failed for " + path);
    const errno = await client.asyncCall("setMode", [resolved.node, mode]);
    if (errno) throw new Error("setMode failed: " + errno);
  } finally {
    client.dispose();
  }
}

async function createShell(runtime, tables) {
  const service = await runtime.processes();
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  transport.data = { filesystem: runtime.filesystem.createIdentity() };
  const output = [];
  await service.adoptRuntimeRoot(transport, {
    memory: [],
    output: (_fd, bytes) => output.push(new TextDecoder().decode(bytes)),
  });
  const notices = [];
  const descriptors = new DescriptorTable();
  tables.push(descriptors);
  const write = (chunks) => {
    for (const chunk of chunks) output.push(new TextDecoder().decode(chunk));
    return chunks.reduce((total, chunk) => total + chunk.length, 0);
  };
  const terminal = {
    kind: "terminal",
    read: () => 0,
    write,
    tryWrite: write,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  };
  descriptors.openAt(1, terminal, 64n, 0n);
  descriptors.inherit(2, descriptors.get(1));
  const codec = createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() });
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec,
    prepareSpawn: () => ({ data: { filesystem: runtime.filesystem.createIdentity() } }),
    postMessage: (message) => notices.push(message),
  });
  const supervisor = await service.ready();
  const pid = transport.pid;
  return {
    output,
    async access(path) {
      const id = supervisor.accessStart(pid, path, "/");
      while (!supervisor.accessReady(pid, id)) await Bun.sleep(1);
      return supervisor.accessTake(pid, id);
    },
    async exec(executable, argv) {
      const child = client.spawn(pid, {
        executable,
        argv,
        env: {},
        cwd: "/",
        job: -1,
        fds: [
          { parent: 1, child: 1 },
          { parent: 2, child: 2 },
        ],
      });
      while (notices.length) await service.runtimeMessage(notices.shift(), pid);
      await supervisor.start(child);
      const exit = await supervisor.waitForExit(pid, child);
      client.wait(pid, child);
      while (notices.length) await service.runtimeMessage(notices.shift(), pid);
      return exit;
    },
  };
}

const source = await readFile(GIT_CLI_URL, "utf8");
assert.ok(source.length > 1024, "packaged git-cli.js must be non-empty");
const tables = [];
const runtime = createRuntime({
  filesystem: { mode: "memory", workerURL: fsWorkerUrl },
});
try {
  // Install an ordinary unregistered +x Wasm interpreter at /bin/bun.
  await runtime.filesystem.writeFile("/bin/bun", catWasm);
  await setMode(runtime, "/bin/bun", 0o755);
  const shell = await createShell(runtime, tables);
  const expected = "#!/bin/bun\\n" + source;

  // 1. Fresh packaged install publishes executable mode 0755, passes X_OK, runs, and disposes.
  const fresh = await installGitProgram(runtime, { source, interpreter: "/bin/bun" });
  assert.equal(await statMode(runtime, "/usr/bin/git"), 0o755);
  assert.equal(await shell.access("/usr/bin/git"), 0);
  const freshExit = await shell.exec("/usr/bin/git", ["git"]);
  assert.deepEqual(freshExit, { kind: "exited", code: 0, status: 0 });
  assert.equal(shell.output.join(""), expected);
  await fresh.dispose();
  assert.equal(await runtime.filesystem.lookup("/usr/bin/git"), undefined);

  // 2. Existing identical pre-K1 non-executable (0600) script is denied before install,
  //    upgraded to executable without taking deletion ownership, runs, and survives dispose.
  await runtime.filesystem.writeFile("/usr/bin/git", expected);
  assert.equal(await statMode(runtime, "/usr/bin/git"), 0o600);
  assert.equal(await shell.access("/usr/bin/git"), -2);
  const adopted = await installGitProgram(runtime, { source, interpreter: "/bin/bun" });
  assert.equal(await statMode(runtime, "/usr/bin/git"), 0o700);
  assert.equal(await shell.access("/usr/bin/git"), 0);
  shell.output.length = 0;
  const adoptedExit = await shell.exec("/usr/bin/git", ["git"]);
  assert.deepEqual(adoptedExit, { kind: "exited", code: 0, status: 0 });
  assert.equal(shell.output.join(""), expected);
  await adopted.dispose();
  assert.equal((await runtime.filesystem.lookup("/usr/bin/git"))?.kind, "file");

  // 3. Conflicting existing file throws GitProgramConflictError without changing mode.
  await runtime.filesystem.writeFile("/usr/bin/git-other", "not git\\n");
  await assert.rejects(
    installGitProgram(runtime, { source, interpreter: "/bin/bun", path: "/usr/bin/git-other" }),
    (error) => error instanceof GitProgramConflictError,
  );
  assert.equal(await statMode(runtime, "/usr/bin/git-other"), 0o600);

  // 4. Adoption upgrade is conditional on verified revision: mutating before conditional setMode
  //    refuses to chmod the mutated file and throws GitProgramConflictError.
  await runtime.filesystem.writeFile("/usr/bin/git-race", expected);
  const origCall = FilesystemClient.prototype.asyncCall;
  let raced = false;
  FilesystemClient.prototype.asyncCall = async function (operation, args, data) {
    if (!raced && operation === "setModeIfVersion") {
      raced = true;
      await runtime.filesystem.writeFile("/usr/bin/git-race", "mutated packed payload\\n");
    }
    return origCall.call(this, operation, args, data);
  };
  try {
    await assert.rejects(
      installGitProgram(runtime, { source, interpreter: "/bin/bun", path: "/usr/bin/git-race" }),
      (error) => error instanceof GitProgramConflictError,
    );
  } finally {
    FilesystemClient.prototype.asyncCall = origCall;
  }
  assert.equal(raced, true);
  assert.equal(await statMode(runtime, "/usr/bin/git-race"), 0o600);
  const listed = await runtime.filesystem.listFiles("/usr/bin");
  assert.deepEqual(listed.filter((entry) => entry.includes(".git-install-")), []);
} finally {
  await runtime.dispose();
  for (const table of tables) table.dispose();
}
`;

test("packaged @waffle-os/git installGitProgram publishes executable modes and upgrades pre-K1 scripts", async () => {
  const gitRoot = resolve(import.meta.dirname, "..");
  const runtimeRoot = resolve(gitRoot, "../waffle");
  const { wasiCat } = await import("../../waffle/tests/fixtures/wasi-cat.js");
  const scratchBase = resolve(process.env.GIT_SCRATCH ?? tmpdir());
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(resolve(scratchBase, "waffle-git-k1-packed-"));
  try {
    const runtimeArchive = resolve(scratch, "waffle-runtime.tgz");
    const gitArchive = resolve(scratch, "waffle-git.tgz");
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", runtimeArchive], {
      cwd: runtimeRoot,
      stdio: "pipe",
    });
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", gitArchive], {
      cwd: gitRoot,
      stdio: "pipe",
    });
    const consumer = resolve(scratch, "consumer");
    await mkdir(consumer, { recursive: true });
    await writeFile(
      resolve(consumer, "package.json"),
      JSON.stringify(
        {
          private: true,
          type: "module",
          dependencies: {
            "@waffle-os/runtime": `file:${runtimeArchive}`,
            "@waffle-os/git": `file:${gitArchive}`,
          },
          overrides: {
            "@waffle-os/runtime": `file:${runtimeArchive}`,
            "@waffle-os/git": `file:${gitArchive}`,
          },
        },
        null,
        2,
      ),
    );
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd: consumer, stdio: "pipe" });
    await writeFile(resolve(consumer, "cat.wasm"), wasiCat());
    await writeFile(resolve(consumer, "verify.mjs"), verifyScript);
    execFileSync("bun", ["verify.mjs"], { cwd: consumer, stdio: "inherit", timeout: 60_000 });
    assert.ok(true);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
