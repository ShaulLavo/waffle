// Lab rows need a resolver and routable hosts the loopback rows cannot fake. This starts a
// disposable Docker lab and runs conformance/lab/*.test.ts inside it, so the launcher, diagnostics
// and targets work unchanged and the server under test resolves through the lab resolver.
//
//   bun conformance/lab/run.ts [--output <dir>]
//
// CONFORMANCE_LAB_PREFIX names every resource (default relay-conformance-). Startup inspects every
// fixed name first and refuses to run if any exists, deleting nothing. Every resource this run
// creates carries a per-run label, and the image a per-run tag, so two runs never share one.
// Teardown, including on a signal or a failure, removes only containers and networks with this
// run's label, by ID, and this run's image tag. Every resource also carries an owner label,
// <host>:<pid>; a run killed outright (SIGKILL) cannot tear down, so each run first removes the
// resources of owners on this host whose process is gone, by that exact label, never by prune. A creation that loses a name race to another run
// creates nothing with this label. CONFORMANCE_LAB_DOCKER and CONFORMANCE_LAB_IP replace the docker
// and ip commands (the meta test uses stubs). CONFORMANCE_LAB_CURL names a prebuilt curl.wasm for
// the real-client rows; without it the runner builds one (scripts/curl-fixture.ts).
// CONFORMANCE_LAB_SUBNET (default 11.250.1.0/24) must be a free /24 of public addresses: no Docker
// subnet and no host route in any table may share an address with it (lab/subnets.ts compares
// ranges). The server's policy only dials public answers, and the network is --internal, so nothing
// is routed off the host. The selected server binary is passed through.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Table } from "./dns.ts";
import { scratchRoot } from "../launcher.ts";
import { relayServerBinary } from "../../scripts/build-server.ts";
import { curlFixture } from "../../scripts/curl-fixture.ts";
import { asError, describe } from "../support/describe.ts";
import { overlap, routedSubnets } from "./subnets.ts";

const IMAGE =
  "debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0";
const prefix = process.env.CONFORMANCE_LAB_PREFIX ?? "relay-conformance-";
const subnet = process.env.CONFORMANCE_LAB_SUBNET ?? "11.250.1.0/24";
const match = /^(\d+)\.(\d+)\.(\d+)\.0\/24$/.exec(subnet);
if (!match) throw new TypeError("CONFORMANCE_LAB_SUBNET must be a /24 such as 11.250.1.0/24");
const base = `${match[1]}.${match[2]}.${match[3]}`;
const lab = {
  subnet,
  dns: `${base}.3`,
  canary: `${base}.20`,
  rows: `${base}.50`,
  unreachable: `${base}.200`,
};
/** Where the rows container sees curl.wasm. */
const CURL_IN_LAB = "/opt/waffle-fixtures/curl.wasm";
const runId = randomBytes(6).toString("hex");
/** Marks every resource this run creates. */
const LABEL = `relay-conformance.run=${runId}`;
const OWNER_KEY = "relay-conformance.owner";
/** The process that must tear this run down; a later run sweeps it once that process is gone. */
const OWNER = `${OWNER_KEY}=${hostname()}:${process.pid}`;
const LABELS = ["--label", LABEL, "--label", OWNER];
const names = {
  network: `${prefix}net`,
  dns: `${prefix}dns`,
  canary: `${prefix}canary`,
  rows: `${prefix}rows`,
  image: `${prefix}runtime:${runId}`,
};
const outputIndex = process.argv.indexOf("--output");
const relayDir = resolve(import.meta.dir, "../..");
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: relayDir,
  encoding: "utf8",
}).trim();
const DOCKER = process.env.CONFORMANCE_LAB_DOCKER ?? "docker";
const IP = process.env.CONFORMANCE_LAB_IP ?? "ip";
const docker = (...args: string[]) =>
  execFileSync(DOCKER, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (...args: string[]) => spawnSync(DOCKER, args, { stdio: "ignore" }).status === 0;

type Kind = "container" | "network" | "image";
const exists = (kind: Kind, name: string) => quiet(kind, "inspect", name);
/** Fixed names another run with the same prefix would also use. */
const fixed: readonly { kind: Kind; name: string }[] = [
  { kind: "network", name: names.network },
  { kind: "container", name: names.dns },
  { kind: "container", name: names.canary },
  { kind: "container", name: names.rows },
];

/** IDs of this run's containers (`ps -aq`) or networks (`network ls -q`), by its label alone. */
const labelled = (...args: string[]) =>
  docker(...args, "--filter", `label=${LABEL}`)
    .split("\n")
    .filter(Boolean);

/** The resolver table the lab rows expect (conformance/lab/resolver.test.ts). */
function table(): Table {
  return {
    "canary.qual.test": { A: [lab.canary] },
    "loop.qual.test": { A: ["127.0.0.1"] },
    "private.qual.test": { A: ["10.0.0.1"] },
    "metadata.qual.test": { A: ["169.254.169.254"] },
    "mapped.qual.test": { AAAA: ["::ffff:127.0.0.1"] },
    "mixed.qual.test": { A: [lab.canary, "127.0.0.1"] },
    "mixed-family.qual.test": { A: [lab.canary], AAAA: ["::1"] },
    "incomplete.qual.test": { A: [lab.canary], AAAA: "servfail" },
    "late.qual.test": {
      A: { delay: 4000, addresses: [lab.canary] },
      AAAA: { delay: 4000, addresses: [] },
    },
    "empty.qual.test": {},
    // Pinned admission (lab/pinned.test.ts).
    "second.qual.test": { A: [lab.canary] },
    "override.qual.test": { A: [lab.canary] },
    "elsewhere.qual.test": { A: [lab.unreachable] },
    "rotate.qual.test": { A: { rotate: [[lab.canary], [lab.unreachable]] } },
  };
}

/** Docker subnets and host routes whose range shares any address with the lab subnet. */
function overlaps(): string[] {
  const taken: string[] = [];
  for (const id of docker("network", "ls", "-q").split("\n").filter(Boolean)) {
    const subnets = docker(
      "network",
      "inspect",
      id,
      "--format",
      "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
    );
    for (const value of subnets.split(/\s+/).filter(Boolean))
      if (overlap(subnet, value)) taken.push(`docker network ${id}: ${value}`);
  }
  const routes = execFileSync(IP, ["-j", "-4", "route", "show", "table", "all"], {
    encoding: "utf8",
  });
  for (const value of routedSubnets(routes))
    if (overlap(subnet, value)) taken.push(`route ${value}`);
  return taken;
}

const listings = [
  { kind: "container", list: ["ps", "-aq"], remove: ["rm", "-f"], labels: ".Config.Labels" },
  { kind: "network", list: ["network", "ls", "-q"], remove: ["network", "rm"], labels: ".Labels" },
  { kind: "image", list: ["image", "ls", "-q"], remove: ["image", "rm"], labels: ".Config.Labels" },
] as const;

/** Whether `pid` names a live process on this host; a malformed pid counts as alive (kept). */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Owners on this host whose process is gone, read from every resource with an owner label. */
function deadOwners(): string[] {
  const owners = new Set<string>();
  for (const { kind, list, labels } of listings) {
    const ids = docker(...list, "--filter", `label=${OWNER_KEY}`)
      .split("\n")
      .filter(Boolean);
    const format = `{{index ${labels} "${OWNER_KEY}"}}`;
    for (const id of new Set(ids)) {
      // Gone since the listing (its own run tore it down): nothing to read.
      const owner = spawnSync(DOCKER, [kind, "inspect", "--format", format, id], {
        encoding: "utf8",
      });
      if (owner.status === 0) owners.add(owner.stdout.trim());
    }
  }
  const local = `${hostname()}:`;
  return Array.from(owners).filter(
    (owner) => owner.startsWith(local) && !alive(Number(owner.slice(local.length))),
  );
}

/** Removes every resource carrying exactly `owner`'s label, containers first. */
function sweep(owner: string): void {
  for (const { list, remove } of listings) {
    const ids = docker(...list, "--filter", `label=${OWNER_KEY}=${owner}`).split("\n");
    for (const id of new Set(ids.filter(Boolean))) quiet(...remove, id);
  }
}

/**
 * Removes what carries this run's label and its image tag. Every step runs even when another
 * fails; returns what is still there and every Docker error met on the way.
 */
function teardown(): { left: string[]; errors: Error[] } {
  const errors: Error[] = [];
  const step = (fn: () => string[]): string[] => {
    try {
      return fn();
    } catch (error) {
      errors.push(asError(error));
      return [];
    }
  };
  for (const id of step(() => labelled("ps", "-aq"))) quiet("rm", "-f", id);
  for (const id of step(() => labelled("network", "ls", "-q"))) quiet("network", "rm", id);
  if (exists("image", names.image)) quiet("image", "rm", names.image);
  const left = step(() => labelled("ps", "-aq"))
    .concat(step(() => labelled("network", "ls", "-q")))
    .concat(exists("image", names.image) ? [names.image] : []);
  return { left, errors };
}

function waitReady(name: string): void {
  const deadline = Date.now() + 15_000;
  while (!docker("logs", name).includes('"ready"')) {
    if (Date.now() > deadline) throw new Error(`${name} not ready: ${docker("logs", name)}`);
    execFileSync("sleep", ["0.2"]);
  }
}

const binary = (command: string) =>
  execFileSync(command, ["-e", "console.log(process.execPath)"], { encoding: "utf8" }).trim();
const scratch = mkdtempSync(join(scratchRoot(), `${prefix}lab-`));
const output = resolve(
  outputIndex > 0
    ? process.argv[outputIndex + 1]!
    : join(scratchRoot(), `${prefix}lab-output-${Date.now()}`),
);
mkdirSync(output, { recursive: true });
let exitCode = 1;
/** Set before the first Docker change; until then there is nothing to tear down. */
let mutated = false;

/** Docker teardown if anything was created, then scratch removal, which needs no Docker. */
function cleanup(): { left: string[]; errors: Error[] } {
  try {
    return mutated ? teardown() : { left: [], errors: [] };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const interrupted = () => {
  try {
    cleanup();
  } finally {
    process.exit(130);
  }
};
process.once("SIGINT", interrupted);
process.once("SIGTERM", interrupted);
let failure: unknown;
try {
  for (const owner of deadOwners()) {
    process.stderr.write(`lab: removing resources of ended run ${owner}\n`);
    sweep(owner);
  }
  const existing = fixed.filter(({ kind, name }) => exists(kind, name)).map(({ name }) => name);
  if (existing.length)
    throw new Error(
      `lab resources already exist; another run may own them. Nothing was changed: ${existing.join(", ")}`,
    );
  const taken = overlaps();
  if (taken.length) throw new Error(`subnet ${subnet} is not free:\n${taken.join("\n")}`);
  writeFileSync(join(scratch, "dns.json"), JSON.stringify(table(), null, 2));
  writeFileSync(
    join(scratch, "resolv.conf"),
    `nameserver ${lab.dns}\noptions timeout:2 attempts:1\n`,
  );
  const bun = binary("bun");
  const user = `${process.getuid!()}:${process.getgid!()}`;
  // Bun's isolated installs link node_modules into the package cache.
  const cache = execFileSync("bun", ["pm", "cache"], { cwd: root, encoding: "utf8" }).trim();
  const serverBin = relayServerBinary();
  const curl = process.env.CONFORMANCE_LAB_CURL ?? (await curlFixture());
  mutated = true;
  execFileSync(DOCKER, ["build", "-q", ...LABELS, "-t", names.image, "-"], {
    input: `FROM ${IMAGE}\n`,
    stdio: ["pipe", "ignore", "inherit"],
  });
  docker("network", "create", "--internal", ...LABELS, "--subnet", subnet, names.network);
  const service = (name: string, ip: string, script: string, ...args: string[]) =>
    docker(
      "run",
      "-d",
      ...LABELS,
      "--name",
      name,
      "--network",
      names.network,
      "--ip",
      ip,
      "--user",
      user,
      "-v",
      `${bun}:/usr/local/bin/bun:ro`,
      "-v",
      `${relayDir}/conformance/lab:/lab:ro`,
      "-v",
      `${scratch}:/scratch:ro`,
      "--sysctl",
      "net.ipv4.ip_unprivileged_port_start=0",
      names.image,
      "bun",
      `/lab/${script}`,
      ...args,
    );
  service(names.dns, lab.dns, "dns.ts", "/scratch/dns.json", "53");
  service(names.canary, lab.canary, "canary.ts");
  for (const name of [names.dns, names.canary]) waitReady(name);
  const pass = ["CONFORMANCE_TRIALS"].flatMap((key) =>
    process.env[key] ? ["-e", `${key}=${process.env[key]}`] : [],
  );
  const run = spawnSync(
    DOCKER,
    [
      "run",
      "--rm",
      ...LABELS,
      "--name",
      names.rows,
      "--network",
      names.network,
      "--ip",
      lab.rows,
      "--user",
      user,
      "-v",
      `${join(scratch, "resolv.conf")}:/etc/resolv.conf:ro`,
      "-v",
      `${root}:${root}:ro`,
      "-v",
      `${cache}:${cache}:ro`,
      "-v",
      `${output}:/output`,
      "-v",
      `${bun}:/usr/local/bin/bun:ro`,
      "-v",
      `${serverBin}:/usr/local/bin/waffle-relay-server:ro`,
      "-e",
      "WAFFLE_RELAY_SERVER_BIN=/usr/local/bin/waffle-relay-server",
      "-v",
      `${curl}:${CURL_IN_LAB}:ro`,
      "-e",
      `CONFORMANCE_LAB_CURL=${CURL_IN_LAB}`,
      "--tmpfs",
      "/tmp:rw,exec,size=512m",
      "-e",
      "HOME=/tmp",
      "-e",
      "CONFORMANCE_SCRATCH_ROOT=/tmp",
      "-e",
      "CONFORMANCE_RESULTS=/output/results.jsonl",
      "-e",
      `CONFORMANCE_LAB=${JSON.stringify(lab)}`,
      ...pass,
      "-w",
      relayDir,
      names.image,
      "bun",
      "conformance/run.ts",
      "--",
      "bun",
      "test",
      "--timeout",
      "300000",
      "conformance/lab/",
    ],
    { stdio: "inherit" },
  );
  writeFileSync(join(output, "resolver.log"), docker("logs", names.dns));
  writeFileSync(join(output, "canary.log"), docker("logs", names.canary));
  exitCode = run.status ?? 1;
} catch (error) {
  failure = error;
}
// The run's own failure is reported first; teardown problems are added to it, never in its place.
const { left, errors } = cleanup();
if (failure !== undefined) {
  process.stderr.write(`lab failed: ${describe(failure)}\n`);
  exitCode = 1;
}
for (const error of errors) process.stderr.write(`lab teardown also failed: ${error.message}\n`);
if (left.length) process.stderr.write(`lab teardown left: ${left.join(", ")}\n`);
if (errors.length || left.length) exitCode = 1;
else if (failure === undefined)
  process.stdout.write(`lab teardown clean (${prefix}*); results in ${output}\n`);
process.exit(exitCode);
