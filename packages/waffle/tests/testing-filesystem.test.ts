import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RootedFilesystem } from "@waffle-os/runtime";
import {
  createTestFilesystem,
  type TestFilesystem,
  type TestFilesystemOptions,
} from "@waffle-os/runtime/testing/filesystem";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function errnoOf(promise: Promise<unknown>): Promise<number | "resolved"> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    expect((error as Error).name).toBe("VfsErrnoError");
    return (error as { errno: number }).errno;
  }
}

async function writeText(root: RootedFilesystem, path: string, text: string): Promise<void> {
  const file = await root.open(path, { access: "write", create: true, truncate: true });
  await file.write(enc.encode(text));
  await file.close();
}

async function names(root: RootedFilesystem, path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const page of root.readdir(path)) {
    for (const entry of page) out.push(dec.decode(entry.name));
  }
  return out.sort();
}

async function withFilesystem(
  options: TestFilesystemOptions,
  run: (fs: TestFilesystem) => Promise<void>,
): Promise<void> {
  const fs = await createTestFilesystem(options);
  try {
    await run(fs);
  } finally {
    await fs.dispose();
  }
}

const ENOENT = 2;
const EEXIST = 17;
const ENOTDIR = 20;
const ENOSPC = 28;
const ENOTEMPTY = 39;
const ELOOP = 40;
const ENOTSUP = 95;
const ESTALE = 116;

for (const storage of ["memory", "disk"] as const) {
  test(`a ${storage} test filesystem runs real rooted semantics and errno codes`, async () => {
    await withFilesystem({ storage }, async (fs) => {
      const top = await fs.root("/");
      await top.mkdir("project/src", { recursive: true });
      await writeText(top, "secret.txt", "outside");
      const project = await fs.root("/project");

      await writeText(project, "src/main.ts", "main");
      expect(dec.decode((await project.readFile("src/main.ts")).bytes)).toBe("main");
      expect(await names(project, ".")).toEqual(["src"]);

      expect(await errnoOf(project.stat("missing"))).toBe(ENOENT);
      expect(await errnoOf(project.readFile("../secret.txt"))).toBe(ENOENT);
      expect(
        await errnoOf(project.open("src", { access: "write", create: true, exclusive: true })),
      ).toBe(EEXIST);
      expect(await errnoOf(project.mkdir("src/main.ts/x"))).toBe(ENOTDIR);
      expect(await errnoOf(project.rmdir("src"))).toBe(ENOTEMPTY);

      await project.symlink("loop-b", "loop-a");
      await project.symlink("loop-a", "loop-b");
      expect(await errnoOf(project.stat("loop-a"))).toBe(ELOOP);

      const stale = (await project.stat("src/main.ts")).version;
      await writeText(project, "src/main.ts", "changed");
      expect(await errnoOf(project.unlink("src/main.ts", { ifVersion: stale }))).toBe(ESTALE);
    });
  });
}

test("disk storage returns durable receipts that reconcile; memory refuses durability", async () => {
  await withFilesystem({ storage: "disk" }, async (fs) => {
    const root = await fs.root("/");
    const stage = await root.stageFile();
    await stage.write(enc.encode("saved"));
    await stage.finish();
    const published = await root.replaceFile("saved.txt", stage, {
      operation: "save-1",
      durability: "durable",
    });
    expect(published.receipt.operation).toBe("save-1");
    expect(await fs.reconcile(root.volume, "save-1")).toEqual({
      status: "committed",
      receipt: published.receipt,
    });
    expect(await fs.reconcile(root.volume, "never-sent")).toEqual({ status: "not-committed" });
    expect((await fs.sync()).some((result) => result.kind === "durable")).toBe(true);
  });

  await withFilesystem({}, async (fs) => {
    const root = await fs.root("/");
    const stage = await root.stageFile();
    await stage.finish();
    const durable = root.replaceFile("f", stage, { operation: "op", durability: "durable" });
    expect(await errnoOf(durable)).toBe(ENOTSUP);
  });
});

test("maxBytes bounds a memory filesystem", async () => {
  await withFilesystem({ storage: "memory", maxBytes: 64 * 1024 }, async (fs) => {
    const root = await fs.root("/");
    const file = await root.open("big", { access: "write", create: true });
    expect(await errnoOf(file.write(new Uint8Array(128 * 1024)))).toBe(ENOSPC);
    await file.close();
  });
});

test("dispose closes every root it handed out", async () => {
  const fs = await createTestFilesystem();
  const root = await fs.root("/");
  await fs.dispose();
  expect(await errnoOf(root.stat("."))).not.toBe("resolved");
});

test("Node runs the test filesystem through the prepared package export", () => {
  const script = `
    import assert from "node:assert/strict";
    import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem";
    const fs = await createTestFilesystem({ storage: "disk" });
    const root = await fs.root("/");
    await root.mkdir("dir");
    await assert.rejects(root.mkdir("dir"), { name: "VfsErrnoError", errno: 17 });
    assert.equal((await root.stat("dir")).kind, "directory");
    await fs.dispose();
  `;
  expect(() =>
    execFileSync("node", ["--input-type=module", "--eval", script], {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "pipe",
    }),
  ).not.toThrow();
});

/** Every module reachable from `entry` through static and dynamic relative imports. */
function importGraph(entry: string): Set<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const relativeImports = transpiler
      .scanImports(readFileSync(file, "utf8"))
      .filter((entry) => entry.path.startsWith("."));
    for (const { path } of relativeImports) pending.push(resolveSource(dirname(file), path));
  }
  return seen;
}

function resolveSource(from: string, specifier: string): string {
  const base = resolve(from, specifier);
  const candidates = [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, join(base, "index.ts")];
  const found = candidates.find((candidate) => existsSync(candidate) && candidate.endsWith(".ts"));
  return found ?? candidates.find(existsSync) ?? base;
}

test("the runtime and kernel Worker graphs never import the test filesystem", () => {
  const root = resolve(import.meta.dir, "..");
  const testing = join(root, "testing/filesystem.ts");
  for (const entry of ["index.ts", "runtime.ts", "browser/fs-worker.ts", "workspaces.ts"]) {
    const graph = importGraph(join(root, entry));
    expect(graph.size).toBeGreaterThan(10);
    expect(graph.has(testing)).toBe(false);
  }
});
