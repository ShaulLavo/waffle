import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import fixture from "../scripts/owned-fixtures/git-local.json" with { type: "json" };
import { gitFilesystem } from "../src/git-filesystem.ts";
import type { GitInstallation, GitInvocation } from "../src/git-types.ts";
import { captureGit } from "./helpers/git-output.ts";
import { gitSnapshot } from "./helpers/git-snapshot.ts";

// Count every load of the prepared backend. Registered before `installGit` is imported, so the
// count starts at zero for this file.
let backendLoads = 0;
Bun.plugin({
  name: "count-git-backend",
  setup(builder) {
    builder.onLoad({ filter: /[\\/]git[\\/]dist[\\/]git-command\.js$/ }, ({ path }) => {
      backendLoads++;
      return { contents: readFileSync(path, "utf8"), loader: "js" };
    });
  },
});
const { installGit } = await import("../src/git.ts");

const env = fixture.provenance.environment;

async function withRuntime(check: (runtime: Runtime, admissions: () => number) => Promise<void>) {
  let admissions = 0;
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    onProcessAdmission() {
      admissions++;
    },
  });
  try {
    await check(runtime, () => admissions);
  } finally {
    await runtime.dispose();
  }
}

function run(installation: GitInstallation, argv: readonly string[], cwd: string) {
  return captureGit(installation.run, { argv, cwd, env });
}

type Step = (typeof fixture.cases)[number]["steps"][number];

async function replayStep(
  runtime: Runtime,
  installation: GitInstallation,
  dir: string,
  step: Step,
  label: string,
) {
  const { action, expected } = step;
  if (action.kind === "write") {
    assert.ok(action.path !== undefined && action.text !== undefined);
    return runtime.filesystem.writeFile(`${dir}/${action.path}`, action.text);
  }
  if (action.kind === "remove") return runtime.filesystem.remove(`${dir}/${action.path}`);
  assert.ok(action.argv && expected);
  const actual = await run(installation, action.argv, dir);
  assert.equal(actual.status, expected.status, `${label}: ${actual.stderr}`);
  if (expected.stdout !== null)
    assert.equal(
      actual.stdout.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, "index <old>..<new>"),
      expected.stdout,
      label,
    );
  if (expected.stderr !== null) assert.equal(actual.stderr, expected.stderr, label);
}

test("installGit loads its backend once on first use and admits no process", async () => {
  await withRuntime(async (runtime, admissions) => {
    const installation = await installGit(runtime);
    try {
      assert.equal(backendLoads, 0, "install loads no Git backend");
      assert.equal(runtime.disposed, false);
      await runtime.filesystem.mkdirp("/lazy");
      assert.equal((await run(installation, ["init"], "/lazy")).status, 0);
      assert.equal((await run(installation, ["status", "--porcelain"], "/lazy")).status, 0);
      assert.equal(backendLoads, 1, "first use shares one loaded backend");
      assert.equal(admissions(), 0);
    } finally {
      await installation.dispose();
    }
  });
});

async function replayCase(
  runtime: Runtime,
  installation: GitInstallation,
  example: (typeof fixture.cases)[number],
) {
  const dir = `/git-${example.id}`;
  await runtime.filesystem.mkdirp(dir);
  for (const [index, step] of example.steps.entries()) {
    const label = `${example.id} step ${index}: ${JSON.stringify(step.action)}`;
    await replayStep(runtime, installation, dir, step, label);
    const actual = await gitSnapshot(gitFilesystem(runtime.filesystem), dir, step.state.history);
    assert.deepEqual(actual, step.state, label);
  }
}

test("installGit replays every recorded native-Git step on the Waffle filesystem", async () => {
  await withRuntime(async (runtime, admissions) => {
    const installation = await installGit(runtime);
    try {
      for (const example of fixture.cases) await replayCase(runtime, installation, example);
      assert.equal(admissions(), 0);
    } finally {
      await installation.dispose();
    }
  });
});

/** Read a promise's state without awaiting it, so a regression that leaves it pending can't hang. */
function observe(promise: Promise<unknown>) {
  let state: "pending" | "fulfilled" | "rejected" = "pending";
  promise.then(
    () => (state = "fulfilled"),
    () => (state = "rejected"),
  );
  return () => state;
}

/** Let every runnable promise job and the I/O they started settle. */
async function drain() {
  for (let turn = 0; turn < 10; turn++) await new Promise((done) => setImmediate(done));
}

test("dispose refuses new commands, joins pending output and leaves the caller's runtime live", async () => {
  await withRuntime(async (runtime, admissions) => {
    const installation = await installGit(runtime);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const invocation: GitInvocation = {
      argv: ["--version"],
      cwd: "/",
      stdout: async () => {
        entered.resolve();
        await gate.promise;
      },
      stderr() {},
    };
    const accepted = installation.run(invocation);
    await entered.promise;
    const disposal = installation.dispose();
    const late = installation.run(invocation);
    const started = [accepted, disposal, late];
    try {
      const acceptedState = observe(accepted);
      const disposalState = observe(disposal);
      const lateState = observe(late);
      await drain();
      assert.equal(lateState(), "rejected", "a command after dispose is refused, not queued");
      await assert.rejects(late, /Git installation is disposed/);
      assert.equal(acceptedState(), "pending", "the accepted command waits for its output");
      assert.equal(disposalState(), "pending", "disposal waits for the accepted command's output");
      assert.equal(installation.dispose(), disposal, "repeated dispose shares one disposal");
    } finally {
      gate.resolve();
      await Promise.allSettled(started);
    }
    assert.equal(await accepted, 0);
    await disposal;
    const reinstalled = await installGit(runtime);
    await reinstalled.dispose();
    assert.equal(runtime.disposed, false);
    await runtime.filesystem.writeFile("/caller-still-live", "yes");
    assert.equal(await runtime.filesystem.readFile("/bin/git"), undefined);
    assert.equal(admissions(), 0);
  });
});
