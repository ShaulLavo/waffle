// The image launcher's teardown against a stub Docker CLI: signals go to the container through the
// daemon (a stopped container is not an error and no host PID is used), a removal the daemon does
// not confirm keeps the container owned, and a stop still cleans up when signal delivery throws.
// The real image path (exit 137 reported as SIGKILL, containers removed) is g5.direct.restart.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchWith, scratchRoot, type Launcher } from "../launcher.ts";
import { imageLauncher, nativeLauncher, type DockerCommand } from "../launchers/native.ts";

const config = {} as Parameters<Launcher["plan"]>[0];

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
  const image = imageLauncher("relay:test", cli.run);
  const server = await launchWith(
    { destinations: [] },
    {
      ...image,
      plan(config, scratch) {
        const plan = image.plan(config, scratch);
        writeFileSync(join(scratch, "container-id"), "abc123\n");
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
    expect(cli.calls).toEqual([["inspect", "--format", "{{.State.Pid}}", "abc123"]]);
    pid = 0;
    expect(() => server.measurementPid()).toThrow("no running relay PID");
  } finally {
    await server.stop("SIGKILL");
  }
}, 60_000);

test("a signal after the container stopped goes through the daemon and is not an error", () => {
  const directory = scratch();
  const kills: unknown[] = [];
  const kill = process.kill;
  process.kill = ((...args: unknown[]) => {
    kills.push(args);
    return true;
  }) as typeof process.kill;
  try {
    const cli = stub((args) =>
      args[0] === "kill"
        ? { status: 1, stderr: "Error response from daemon: container abc is not running\n" }
        : { status: 0, stderr: "" },
    );
    const plan = imageLauncher("relay:test", cli.run).plan(config, directory);
    plan.signal!("SIGTERM");
    // Once `docker run` has written the container ID, signals name it rather than the name.
    writeFileSync(join(directory, "container-id"), "abc123\n");
    plan.signal!("SIGKILL");
    expect(cli.calls.slice(0, 2)).toEqual([
      ["kill", "--signal", "SIGTERM", String(plan.args[plan.args.indexOf("--name") + 1])],
      ["kill", "--signal", "SIGKILL", "abc123"],
    ]);
    expect(kills).toEqual([]);
    const failing = stub(() => ({ status: 1, stderr: "Error response from daemon: denied\n" }));
    const other = imageLauncher("relay:test", failing.run).plan(config, scratch());
    expect(() => other.signal!("SIGTERM")).toThrow("denied");
  } finally {
    process.kill = kill;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a removal the daemon does not confirm keeps the container owned", () => {
  const directory = scratch();
  let removal = { status: 1, stderr: "Error response from daemon: removal already in progress\n" };
  const cli = stub(() => removal);
  const launcher = imageLauncher("relay:test", cli.run);
  const plan = launcher.plan(config, directory);
  const name = String(plan.args[plan.args.indexOf("--name") + 1]);
  try {
    expect(() => plan.cleanup!()).toThrow("was not removed");
    expect(Array.from(launcher.live)).toEqual([name]);
    removal = { status: 1, stderr: `Error response from daemon: No such container: ${name}\n` };
    plan.cleanup!();
    expect(Array.from(launcher.live)).toEqual([]);
    expect(cli.calls).toEqual([
      ["rm", "-f", name],
      ["rm", "-f", name],
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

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
