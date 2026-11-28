import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { FilesystemClient } from "@waffle-os/runtime/fs/client";
import { installGitProgram } from "../../src/program";

/** Dev-only: dispose removes only the script it created, never a caller's replacement. */
const source = "console.log('git');\n";

async function symlink(runtime: Runtime, path: string, target: string) {
  const client = new FilesystemClient(runtime.filesystem.fork());
  try {
    const slash = path.lastIndexOf("/");
    const directory = await client.asyncCall("preopen", [path.slice(0, slash) || "/"]);
    const resolved = await client.asyncCall("resolve", [directory, path.slice(slash + 1), false]);
    const errno = await client.asyncCall("symlink", [resolved, target]);
    if (errno) throw new Error(`symlink ${path}: errno ${errno}`);
  } finally {
    client.dispose();
  }
}

const moved = (path: string) => `/opt/${path.slice(path.lastIndexOf("/") + 1)}`;

type Replace = (runtime: Runtime, path: string) => Promise<void>;
const cases: Record<string, Replace | undefined> = {
  untouched: undefined,
  "moved script behind a symlink": async (runtime, path) => {
    await runtime.filesystem.mkdirp("/opt");
    await runtime.filesystem.move(path, moved(path));
    await symlink(runtime, path, moved(path));
  },
  "new file with identical bytes": async (runtime, path) => {
    const bytes = await runtime.filesystem.readFile(path);
    await runtime.filesystem.remove(path);
    await runtime.filesystem.writeFile(path, bytes!);
  },
  directory: async (runtime, path) => {
    await runtime.filesystem.remove(path);
    await runtime.filesystem.mkdirp(path);
  },
  "changed bytes": (runtime, path) => runtime.filesystem.writeFile(path, "caller\n"),
};

async function statMode(runtime: Runtime, path: string): Promise<number | null> {
  const client = new FilesystemClient(runtime.filesystem.fork());
  try {
    const root = (await client.asyncCall("preopen", ["/"])) as number;
    const resolved = (await client.asyncCall("resolve", [root, path.slice(1), false])) as
      | { node?: number }
      | number;
    if (typeof resolved === "number" || resolved.node === undefined) return null;
    const stat = (await client.asyncCall("stat", [resolved.node])) as { mode?: number };
    return stat.mode ?? null;
  } finally {
    client.dispose();
  }
}

async function entries(runtime: Runtime, path: string) {
  const entry = await runtime.filesystem.lookup(path);
  const target = await runtime.filesystem.lookup(moved(path));
  return { entry: entry?.kind ?? null, optTarget: target?.kind ?? null };
}

Reflect.set(globalThis, "gitDispose", async () => {
  const runtime = createRuntime({
    filesystem: { mode: "memory", workerURL: new URL("./fs-worker.js", location.href) },
  });
  const results: Record<string, unknown> = {};
  try {
    let index = 0;
    for (const [name, replace] of Object.entries(cases)) {
      const path = `/usr/bin/git-${index++}`;
      const installation = await installGitProgram(runtime, { source, path });
      const installedMode = await statMode(runtime, path);
      if (installedMode === null || (installedMode & 0o100) === 0)
        throw new Error(`expected executable mode for ${path}, got ${installedMode}`);
      await replace?.(runtime, path);
      await installation.dispose();
      await installation.dispose();
      results[name] = await entries(runtime, path);
    }
    const legacyPath = "/usr/bin/git-legacy";
    await runtime.filesystem.writeFile(legacyPath, `#!/bin/bun\n${source}`);
    const beforeMode = await statMode(runtime, legacyPath);
    if (beforeMode !== 0o600) throw new Error(`expected pre-K1 0o600 mode, got ${beforeMode}`);
    const adopted = await installGitProgram(runtime, { source, path: legacyPath });
    const upgradedMode = await statMode(runtime, legacyPath);
    if (upgradedMode === null || (upgradedMode & 0o100) === 0)
      throw new Error(`expected upgraded executable mode, got ${upgradedMode}`);
    await adopted.dispose();
    results["pre-k1 identical"] = await entries(runtime, legacyPath);
    return { ok: true, results };
  } catch (error) {
    return { ok: false, results, error: error instanceof Error ? `${error.message}\n${error.stack}` : String(error) };
  } finally {
    await runtime.dispose();
  }
});
