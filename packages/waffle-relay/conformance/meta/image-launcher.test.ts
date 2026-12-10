// The image launcher's teardown against a stub Docker CLI: signals go to the container through the
// daemon (a stopped container is not an error and no host PID is used), a signal before the
// container exists fails so the stop does not wait for the CLI, a removal the daemon does not
// confirm fails the stop, every container carries the run label its exit sweep removes, and a stop
// still cleans up when signal delivery throws. With Docker present, a container the daemon creates
// after its launch gave up is removed by that sweep. The real image path (exit 137 reported as
// SIGKILL, containers removed) is g5.direct.restart.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { launchWith, scratchRoot, type Launcher } from "../launcher.ts";
import { imageLauncher, nativeLauncher, type DockerCommand } from "../launchers/native.ts";
import { OWNER_KEY, ownerLabel, removeOwned } from "../support/docker-labels.ts";

const config = {} as Parameters<Launcher["plan"]>[0];
/** A container ID as the daemon reports it. */
const ID = "0123456789abcdef".repeat(4);

/** A stub CLI that records every command and answers from `reply`. */
function stub(
  reply: (args: readonly string[]) => { status: number; stderr: string; stdout?: string },
) {
  const calls: string[][] = [];
  const run: DockerCommand = (args) => {
    calls.push(args.slice());
    const result = reply(args);
    return { ...result, stdout: result.stdout ?? "" };
  };
  return { calls, run };
}

function scratch() {
  return mkdtempSync(join(scratchRoot(), "relay-conformance-image-"));
}

test("the benchmark PID comes from the running container", async () => {
  let pid = process.pid;
  const cli = stub(() => ({ status: 0, stderr: "", stdout: `${pid}\n` }));
  const image = imageLauncher("relay:test", { run: cli.run });
  const server = await launchWith(
    { destinations: [] },
    {
      ...image,
      plan(config, scratch) {
        const plan = image.plan(config, scratch);
        writeFileSync(join(scratch, "container-id"), `${ID}\n`);
        return {
          ...plan,
          command: process.execPath,
          args: [join(import.meta.dir, "../fixtures/server-stub.ts")],
          signal: undefined,
        };
      },
    },
  );
  try {
    expect(cli.calls).toEqual([]);
    expect(server.pid).not.toBe(pid);
    expect(server.measurementPid()).toBe(pid);
    expect(cli.calls).toEqual([["inspect", "--format", "{{.State.Pid}}", ID]]);
    pid = 0;
    expect(() => server.measurementPid()).toThrow("no running relay PID");
  } finally {
    await server.stop("SIGKILL");
  }
}, 60_000);

test("a signal after the container stopped goes through the daemon and is not an error", () => {
  const directory = scratch();
  const other = scratch();
  const kills: unknown[] = [];
  const kill = process.kill;
  process.kill = ((...args: unknown[]) => {
    kills.push(args);
    return true;
  }) as typeof process.kill;
  try {
    let answer = "Error response from daemon: No such container: relay\n";
    const cli = stub((args) =>
      args[0] === "kill" ? { status: 1, stderr: answer } : { status: 0, stderr: "" },
    );
    const plan = imageLauncher("relay:test", { run: cli.run }).plan(config, directory);
    const name = String(plan.args[plan.args.indexOf("--name") + 1]);
    // Before `docker run` has created the container there is nothing to signal: no cidfile, the
    // empty one the CLI creates when it starts, or a partly written ID.
    const cidfile = join(directory, "container-id");
    expect(() => plan.signal!("SIGTERM")).toThrow("the container is not created yet");
    writeFileSync(cidfile, "");
    expect(() => plan.signal!("SIGTERM")).toThrow("the container is not created yet");
    writeFileSync(cidfile, ID.slice(0, 12));
    expect(() => plan.signal!("SIGTERM")).toThrow("the container is not created yet");
    // Once it has written the container ID, signals name it, and a stopped or removed container
    // means the signal is no longer needed.
    writeFileSync(cidfile, `${ID}\n`);
    plan.signal!("SIGKILL");
    answer = `Error response from daemon: container ${ID} is not running\n`;
    plan.signal!("SIGKILL");
    expect(cli.calls).toEqual([
      ["kill", "--signal", "SIGTERM", name],
      ["kill", "--signal", "SIGTERM", name],
      ["kill", "--signal", "SIGTERM", name],
      ["kill", "--signal", "SIGKILL", ID],
      ["kill", "--signal", "SIGKILL", ID],
    ]);
    expect(kills).toEqual([]);
    const failing = stub(() => ({ status: 1, stderr: "Error response from daemon: denied\n" }));
    const denied = imageLauncher("relay:test", { run: failing.run }).plan(config, other);
    writeFileSync(join(other, "container-id"), `${ID}\n`);
    expect(() => denied.signal!("SIGTERM")).toThrow("denied");
  } finally {
    process.kill = kill;
    rmSync(directory, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("a removal the daemon does not confirm fails the stop", () => {
  const directory = scratch();
  let removal = { status: 1, stderr: "Error response from daemon: removal already in progress\n" };
  const cli = stub(() => removal);
  const plan = imageLauncher("relay:test", { run: cli.run }).plan(config, directory);
  const name = String(plan.args[plan.args.indexOf("--name") + 1]);
  try {
    // The empty cidfile `docker run` creates when it starts names no container: removal uses the
    // name.
    writeFileSync(join(directory, "container-id"), "");
    expect(() => plan.cleanup!()).toThrow("was not removed");
    removal = { status: 1, stderr: `Error response from daemon: No such container: ${name}\n` };
    plan.cleanup!();
    expect(cli.calls).toEqual([
      ["rm", "-f", name],
      ["rm", "-f", name],
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every container carries the run and owner labels, and the sweep removes the run's", () => {
  const directory = scratch();
  const cli = stub((args) =>
    args[0] === "ps" ? { status: 0, stderr: "", stdout: "abc\ndef\n" } : { status: 0, stderr: "" },
  );
  const launcher = imageLauncher("relay:test", { run: cli.run });
  try {
    const { args } = launcher.plan(config, directory);
    const labels = args.flatMap((value, index) => (args[index - 1] === "--label" ? [value] : []));
    expect(labels).toEqual([launcher.label, `${OWNER_KEY}=${hostname()}:${process.pid}`]);
    expect(launcher.sweep()).toEqual(["abc", "def"]);
    expect(cli.calls).toEqual([
      ["ps", "-aq", "--filter", `label=${launcher.label}`],
      ["rm", "-f", "abc", "def"],
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The row cap a launch must fail within (support/rows.ts). */
const ROW_CAP_MS = 30_000;

test("a launch whose container is never created fails inside the row cap", async () => {
  const directory = scratch();
  // A CLI that never asks the daemon for anything, standing in for a stalled `docker run`.
  const cli = join(directory, "docker");
  writeFileSync(cli, "#!/bin/sh\nexec sleep 120\n", { mode: 0o755 });
  const missing = { status: 1, stderr: "Error response from daemon: No such container: relay\n" };
  const docker = stub((args) => (args[0] === "ps" ? { status: 0, stderr: "" } : missing));
  const launcher = imageLauncher("relay:test", { run: docker.run, cli });
  const started = performance.now();
  try {
    await expect(launchWith({ destinations: [] }, launcher)).rejects.toThrow(
      "server not ready within 20 s",
    );
    expect(performance.now() - started).toBeLessThan(ROW_CAP_MS);
    expect(docker.calls.map((args) => args[0])).toEqual(["kill", "rm"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

const docker = (...args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8", timeout: 30_000 });
const hasDocker = docker("version", "--format", "{{.Server.Version}}").status === 0;

/**
 * How long the stand-in daemon takes to create the container: well past the 20 s ready timeout, so
 * the row's own removal has run by then.
 */
const LATE_CREATE_S = 25;

/** Kills the process whose PID `file` holds, if it is still there. */
function cancel(file: string): void {
  if (!existsSync(file)) return;
  try {
    process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
  } catch {}
}

test.skipIf(!hasDocker)(
  "a container the daemon creates after its launch gave up is removed by the run's sweep",
  async () => {
    const directory = scratch();
    const created = join(directory, "created");
    const pending = join(directory, "late.pid");
    // An empty image: the container is created, never started.
    const image = `relay-conformance-meta:${randomBytes(6).toString("hex")}`;
    const imported = spawnSync("docker", ["import", "-", image], { input: Buffer.alloc(10_240) });
    if (imported.status !== 0) throw new Error(`docker import failed: ${imported.stderr}`);
    // `docker run` that, like the real CLI, creates its cidfile empty at once, but asks the daemon
    // for the container only after the launch has killed it. The request outlives the CLI, as one
    // already sent to the daemon does; the test cancels it if it fails first.
    const cli = join(directory, "docker");
    writeFileSync(
      cli,
      `#!/bin/bash
[ "$1" = run ] || exec docker "$@"
shift
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --sig-proxy=false) ;;
    --cidfile) : > "$2"; shift ;;
    *) args+=("$1") ;;
  esac
  shift
done
late() { sleep ${LATE_CREATE_S}; docker create "\${args[@]}" && touch ${JSON.stringify(created)}; }
late </dev/null >/dev/null 2>&1 &
echo $! > ${JSON.stringify(pending)}
wait
`,
      { mode: 0o755 },
    );
    const calls: string[][] = [];
    const run: DockerCommand = (args) => {
      calls.push(args.slice());
      const result = docker(...args);
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    const launcher = imageLauncher(image, { cli, run });
    let name = "";
    const naming: Launcher = {
      ...launcher,
      plan(config, scratch) {
        const plan = launcher.plan(config, scratch);
        name = String(plan.args[plan.args.indexOf("--name") + 1]);
        return plan;
      },
    };
    const labelled = () =>
      docker("ps", "-aq", "--filter", `label=${launcher.label}`).stdout.split("\n").filter(Boolean);
    const started = performance.now();
    try {
      await expect(launchWith({ destinations: [] }, naming)).rejects.toThrow(
        "server not ready within 20 s",
      );
      expect(performance.now() - started).toBeLessThan(ROW_CAP_MS);
      // The empty cidfile names nothing: the stop signals and removes the container by name.
      expect(calls).toEqual([
        ["kill", "--signal", "SIGKILL", name],
        ["rm", "-f", name],
      ]);
      const deadline = performance.now() + LATE_CREATE_S * 1000;
      while (!existsSync(created)) {
        if (performance.now() > deadline) throw new Error("the stand-in daemon never created it");
        await Bun.sleep(100);
      }
      expect(labelled()).toHaveLength(1);
      expect(launcher.sweep()).toHaveLength(1);
      expect(labelled()).toEqual([]);
    } finally {
      cancel(pending);
      launcher.sweep();
      docker("image", "rm", "-f", image);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

const wrapper = join(import.meta.dir, "../run.ts");

for (const end of ["exits", "is killed"] as const)
  test.skipIf(!hasDocker)(
    `the wrapper removes the containers of a command that ${end}, and only those`,
    () => {
      const directory = scratch();
      const pidFile = join(directory, "pid");
      const image = `relay-conformance-meta:${randomBytes(6).toString("hex")}`;
      const imported = spawnSync("docker", ["import", "-", image], { input: Buffer.alloc(10_240) });
      if (imported.status !== 0) throw new Error(`docker import failed: ${imported.stderr}`);
      // Another process's container: the wrapper must leave it alone.
      const other = ownerLabel(2 ** 22 + 1);
      const sibling = docker("create", "--label", other, image, "none").stdout.trim();
      expect(sibling).toMatch(/^[0-9a-f]{64}$/);
      // A command that creates a container under its own owner label, then ends with no exit
      // handler run: on its own, or by SIGKILL.
      const command = `
        const { spawnSync } = require("node:child_process");
        require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        const label = ${JSON.stringify(`${OWNER_KEY}=${hostname()}:`)} + process.pid;
        const create = ["create", "--label", label, ${JSON.stringify(image)}, "none"];
        if (spawnSync("docker", create).status) process.exit(3);
        ${end === "is killed" ? 'process.kill(process.pid, "SIGKILL");' : ""}
      `;
      try {
        const result = spawnSync(
          "bun",
          ["--no-env-file", wrapper, "--no-build", "--", "bun", "--no-env-file", "-e", command],
          {
            encoding: "utf8",
            timeout: 60_000,
            env: { ...process.env, CONFORMANCE_SCRATCH_ROOT: directory },
          },
        );
        expect(result.status).toBe(end === "exits" ? 0 : 1);
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(docker("ps", "-aq", "--filter", `label=${ownerLabel(pid)}`).stdout.trim()).toBe("");
        const kept = docker("ps", "-aq", "--no-trunc", "--filter", `id=${sibling}`).stdout.trim();
        expect(kept).toBe(sibling);
      } finally {
        if (existsSync(pidFile)) removeOwned(Number(readFileSync(pidFile, "utf8")));
        docker("rm", "-f", sibling);
        docker("image", "rm", "-f", image);
        rmSync(directory, { recursive: true, force: true });
      }
    },
    90_000,
  );

test("a stop whose signal delivery throws still kills the process and runs cleanup", async () => {
  const cleaned: string[] = [];
  // A stand-in server: prints a ready line and waits.
  const ready = JSON.stringify({
    event: "ready",
    listen: { host: "127.0.0.1", port: 1 },
    diagnostics: { host: "127.0.0.1", port: 1 },
  });
  const launcher: Launcher = {
    kind: "native",
    plan: () => ({
      command: process.execPath,
      args: ["-e", `console.log(${JSON.stringify(ready)}); setInterval(() => {}, 1000);`],
      signal: () => {
        throw new Error("delivery failed");
      },
      cleanup: () => void cleaned.push("cleanup"),
    }),
  };
  const server = await launchWith({ destinations: [] }, launcher);
  await expect(server.stop()).rejects.toThrow("delivery failed");
  expect(server.measurementPid()).toBe(server.pid);
  expect(cleaned).toEqual(["cleanup"]);
  expect((await server.exited).signal).toBe("SIGKILL");
});

test("the native launcher refuses a binary and an image set together", () => {
  const saved = {
    bin: process.env.WAFFLE_RELAY_SERVER_BIN,
    image: process.env.WAFFLE_RELAY_SERVER_IMAGE,
  };
  process.env.WAFFLE_RELAY_SERVER_BIN = "/unused/relay";
  process.env.WAFFLE_RELAY_SERVER_IMAGE = "ghcr.io/example/relay@sha256:00";
  try {
    expect(() => nativeLauncher()).toThrow(
      "Set only one of WAFFLE_RELAY_SERVER_BIN or WAFFLE_RELAY_SERVER_IMAGE; both are set",
    );
  } finally {
    for (const [key, value] of [
      ["WAFFLE_RELAY_SERVER_BIN", saved.bin],
      ["WAFFLE_RELAY_SERVER_IMAGE", saved.image],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
