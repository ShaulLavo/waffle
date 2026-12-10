// The lab runner's ownership rules, against a stub docker: a name collision refuses before any
// mutation, every exit path (failure, lost race, signal) removes only what carries this run's
// label and its own image tag, and another run's resources survive.
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const runner = join(import.meta.dir, "../lab/run.ts");
const stub = join(import.meta.dir, "../fixtures/docker-stub.ts");
const ipStub = join(import.meta.dir, "../fixtures/ip-stub.ts");
const prefix = "relay-meta-lab-";
const names = {
  network: `${prefix}net`,
  dns: `${prefix}dns`,
  canary: `${prefix}canary`,
  rows: `${prefix}rows`,
};
const MUTATING = /^(build|run|rm|network (create|rm)|image rm)\b/;
const REMOVAL = /^(rm|network rm|image rm)\b/;

function scratch() {
  const dir = mkdtempSync(join(scratchRoot(), "relay-meta-lab-"));
  const state = () =>
    JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as {
      kind: string;
      name: string;
      id: string;
      label: string;
    }[];
  const calls = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  return {
    dir,
    env: (extra: Record<string, string>) => ({
      ...process.env,
      CONFORMANCE_LAB_DOCKER: stub,
      // Host routes come from STUB_ROUTES (none by default), never from this host.
      CONFORMANCE_LAB_IP: ipStub,
      CONFORMANCE_LAB_PREFIX: prefix,
      // A documentation range no host routes, so a real lab on this host cannot collide.
      CONFORMANCE_LAB_SUBNET: "203.0.113.0/24",
      CONFORMANCE_SCRATCH_ROOT: dir,
      // The stub never reads the mount, so no curl is built.
      CONFORMANCE_LAB_CURL: join(dir, "curl.wasm"),
      STUB_DIR: dir,
      ...extra,
    }),
    calls,
    removals: () => calls().filter((call) => REMOVAL.test(call)),
    /** The image tag this run built. */
    tag: () =>
      calls()
        .find((call) => call.startsWith("build"))!
        .split(" -t ")[1]!
        .split(" ")[0]!,
    state,
    /** Runner scratch left behind (lab directories), excluding the stub's own files. */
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
      env: run.env({ STUB_EXISTING: `network:${names.network}` }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Nothing was changed");
    expect(run.calls().filter((call) => MUTATING.test(call))).toEqual([]);
    expect(run.state().map((entry) => entry.name)).toEqual([names.network]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a race lost after preflight removes only this run's image; the winner's resources stay", () => {
  const run = scratch();
  // Another run with the same prefix: its image under its own tag, and its network created
  // between this run's preflight and its network create.
  const theirImage = `${prefix}runtime:local`;
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({
        STUB_EXISTING: `image:${theirImage}`,
        STUB_RACE: `network:${names.network}`,
      }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    const ours = run.tag();
    expect(ours).not.toBe(theirImage);
    expect(run.removals()).toEqual([`image rm ${ours}`]);
    expect(run.state().map((entry) => entry.name)).toEqual([theirImage, names.network]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a failure after setup removes everything this run created, by ID", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({ STUB_FAIL: "logs relay-meta-lab-dns::stub: no logs" }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(run.removals()).toEqual([
      `rm -f id-container-${names.dns}`,
      `rm -f id-container-${names.canary}`,
      `network rm id-network-${names.network}`,
      `image rm ${run.tag()}`,
    ]);
    expect(run.state()).toEqual([]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a supernet route or Docker subnet covering the lab /24 refuses before any change", () => {
  for (const extra of <Record<string, string>[]>[
    { STUB_ROUTES: JSON.stringify([{ dst: "203.0.0.0/8", dev: "eth9", type: "unicast" }]) },
    { STUB_NETWORKS: "theirs=203.0.0.0/16" },
  ]) {
    const run = scratch();
    try {
      const result = spawnSync("bun", [runner], { env: run.env(extra), encoding: "utf8" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("subnet 203.0.113.0/24 is not free");
      expect(run.calls().filter((call) => MUTATING.test(call))).toEqual([]);
    } finally {
      run.cleanup();
    }
  }
});

test("a disjoint /24 in the same /16, as a route or a Docker subnet, does not block the lab", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({
        STUB_ROUTES: JSON.stringify([{ dst: "203.0.112.0/24", dev: "eth9" }, { dst: "default" }]),
        STUB_NETWORKS: "theirs=203.0.114.0/24",
        // Stop at the first change: the preflight passed.
        STUB_FAIL: "build -q::stub: no build",
      }),
      encoding: "utf8",
    });
    expect(result.stderr).not.toContain("is not free");
    expect(result.stderr).toContain("stub: no build");
    expect(run.calls().some((call) => call.startsWith("build"))).toBe(true);
  } finally {
    run.cleanup();
  }
});

test("a listing failure before any change touches no Docker resource and removes scratch", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({ STUB_FAIL: "network ls::stub: listing failed" }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("lab failed: ");
    expect(result.stderr).toContain("stub: listing failed");
    // Setup never created anything, so teardown makes no Docker call at all.
    expect(run.calls().filter((call) => call.startsWith("network ls"))).toHaveLength(1);
    expect(run.calls().filter((call) => MUTATING.test(call))).toEqual([]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("a listing failure in teardown is added after the original error, and scratch is removed", () => {
  const run = scratch();
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({
        STUB_FAIL:
          "logs relay-meta-lab-dns::stub: no logs;ps -aq --filter label=relay-conformance.run=::stub: ps failed",
      }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    const original = result.stderr.indexOf("lab failed: ");
    const added = result.stderr.indexOf("lab teardown also failed: ");
    expect(original).toBeGreaterThanOrEqual(0);
    expect(result.stderr.slice(original)).toContain("stub: no logs");
    expect(added).toBeGreaterThan(original);
    expect(result.stderr.slice(added)).toContain("stub: ps failed");
    // The steps that still work still run: the network and the image go.
    expect(run.removals()).toEqual([
      `network rm id-network-${names.network}`,
      `image rm ${run.tag()}`,
    ]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("resources of an ended run on this host are swept by exact owner label; others stay", () => {
  const run = scratch();
  // A run killed outright left the lab's fixed names behind; its process is gone.
  const dead = `${hostname()}:${spawnSync("true").pid}`;
  const living = `${hostname()}:${process.pid}`;
  try {
    const result = spawnSync("bun", [runner], {
      env: run.env({
        STUB_OWNED: [
          `container:${names.dns}@${dead}`,
          `network:${names.network}@${dead}`,
          `image:${prefix}runtime:old@${dead}`,
          `image:${prefix}runtime:alive@${living}`,
          `image:${prefix}runtime:elsewhere@another-host:1`,
        ].join(","),
        // Stop right after the sweep and preflight, before this run creates anything.
        STUB_FAIL: "build -q::stub: no build",
      }),
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`removing resources of ended run ${dead}`);
    // The preflight then found the fixed names free.
    expect(result.stderr).not.toContain("Nothing was changed");
    expect(run.removals()).toEqual([
      `rm -f owned-container-${names.dns}`,
      `network rm owned-network-${names.network}`,
      `image rm owned-image-${prefix}runtime:old`,
    ]);
    expect(run.state().map((entry) => entry.name)).toEqual([
      `${prefix}runtime:alive`,
      `${prefix}runtime:elsewhere`,
    ]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
});

test("an interrupt during the rows run removes exactly this run's resources", async () => {
  const run = scratch();
  const theirs = `${prefix}runtime:another`;
  try {
    const child = spawn("bun", [runner], {
      env: run.env({ STUB_HANG: "run --rm", STUB_EXISTING: `image:${theirs}` }),
      detached: true,
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const deadline = performance.now() + 30_000;
    const started = () =>
      existsSync(join(run.dir, "log")) && run.calls().some((call) => call.startsWith("run --rm"));
    while (!started()) {
      if (performance.now() > deadline) throw new Error("the rows run never started");
      await Bun.sleep(50);
    }
    // Ctrl-C reaches the whole process group, docker included.
    process.kill(-child.pid!, "SIGINT");
    expect(await exited).not.toBe(0);
    expect(run.removals()).toEqual([
      `rm -f id-container-${names.dns}`,
      `rm -f id-container-${names.canary}`,
      `network rm id-network-${names.network}`,
      `image rm ${run.tag()}`,
    ]);
    expect(run.state().map((entry) => entry.name)).toEqual([theirs]);
    expect(run.leftovers()).toEqual([]);
  } finally {
    run.cleanup();
  }
}, 60_000);
