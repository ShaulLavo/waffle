// The lab runner's ownership rules, against a stub docker: a name collision refuses before any
// mutation, and every exit path (failure, conflict, signal) removes only what this run created.
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const runner = join(import.meta.dir, "../lab/run.ts");
const stub = join(import.meta.dir, "../fixtures/docker-stub.ts");
const prefix = "relay-meta-lab-";
const names = {
  image: `${prefix}runtime:local`,
  network: `${prefix}net`,
  dns: `${prefix}dns`,
  canary: `${prefix}canary`,
  rows: `${prefix}rows`,
};
const MUTATING = /^(build|run|rm|network (create|rm)|image rm)\b/;

function scratch() {
  const dir = mkdtempSync(join(scratchRoot(), "relay-meta-lab-"));
  return {
    dir,
    env: (extra: Record<string, string>) => ({
      ...process.env,
      CONFORMANCE_LAB_DOCKER: stub,
      CONFORMANCE_LAB_PREFIX: prefix,
      // A documentation range no host routes, so a real lab on this host cannot collide.
      CONFORMANCE_LAB_SUBNET: "203.0.113.0/24",
      CONFORMANCE_SCRATCH_ROOT: dir,
      STUB_DIR: dir,
      ...extra,
    }),
    calls: () => readFileSync(join(dir, "log"), "utf8").trim().split("\n"),
    exists: (name: string) => existsSync(join(dir, "state", encodeURIComponent(name))),
    /** Runner scratch left behind (lab and output directories), excluding the stub's own files. */
    leftovers: () =>
      readdirSync(dir).filter(
        (entry) => entry.startsWith(`${prefix}lab-`) && !entry.includes("output"),
      ),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("an existing resource refuses the run before any mutation, and stays", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({ STUB_EXISTING: names.network }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Nothing was changed");
    expect(run.calls().filter((call) => MUTATING.test(call))).toEqual([]);
    expect(run.exists(names.network)).toBe(true);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a name lost to a race is not removed; what this run created is", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({
        STUB_FAIL: "network create",
        STUB_FAIL_MSG: `Error response from daemon: network with name ${names.network} already exists`,
      }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    const removals = run.calls().filter((call) => /^(rm|network rm|image rm)\b/.test(call));
    expect(removals).toEqual([`image rm ${names.image}`]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a failed creation is cleaned up with everything else this run created", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({ STUB_FAIL: "run -d", STUB_FAIL_MSG: "stub: container failed to start" }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    const removals = run.calls().filter((call) => /^(rm|network rm|image rm)\b/.test(call));
    expect(removals).toEqual([
      `rm -f ${names.dns}`,
      `network rm ${names.network}`,
      `image rm ${names.image}`,
    ]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("an interrupt during the rows run removes exactly this run's resources", async () => {
  const run = scratch();
  try {
    const child = spawn("bun", [runner], {
      env: run.env({ STUB_HANG: "run --rm" }),
      detached: true,
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const deadline = performance.now() + 30_000;
    while (
      !existsSync(join(run.dir, "log")) ||
      !run.calls().some((call) => call.startsWith("run --rm"))
    ) {
      if (performance.now() > deadline) throw new Error("the rows run never started");
      await Bun.sleep(50);
    }
    // Ctrl-C reaches the whole process group, docker included.
    process.kill(-child.pid!, "SIGINT");
    expect(await exited).not.toBe(0);
    const removals = run.calls().filter((call) => /^(rm|network rm|image rm)\b/.test(call));
    expect(removals).toEqual([
      `rm -f ${names.rows}`,
      `rm -f ${names.canary}`,
      `rm -f ${names.dns}`,
      `network rm ${names.network}`,
      `image rm ${names.image}`,
    ]);
    for (const name of Object.values(names)) expect(run.exists(name), name).toBe(false);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
}, 60_000);
