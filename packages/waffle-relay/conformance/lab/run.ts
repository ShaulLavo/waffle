// Lab rows need a resolver and routable hosts the loopback rows cannot fake. This starts a
// disposable Docker lab and runs conformance/lab/*.test.ts inside it, so the launcher, diagnostics
// and targets work unchanged and the server under test resolves through the lab resolver.
//
//   bun conformance/lab/run.ts [--output <dir>]
//
// CONFORMANCE_LAB_PREFIX names every resource (default relay-conformance-); teardown removes only
// those names. CONFORMANCE_LAB_SUBNET (default 11.250.1.0/24) must be a free /24 of public
// addresses: the server's policy only dials public answers, and the network is --internal, so
// nothing is routed off the host. The selected server (WAFFLE_RELAY_CONFORMANCE_SERVER, and
// WAFFLE_RELAY_SERVER_BIN or WAFFLE_RELAY_TS_RUNTIME) is passed through.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Table } from "./dns.ts";
import { scratchRoot } from "../launcher.ts";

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
const names = {
  network: `${prefix}net`,
  dns: `${prefix}dns`,
  canary: `${prefix}canary`,
  rows: `${prefix}rows`,
  image: `${prefix}runtime:local`,
};
const outputIndex = process.argv.indexOf("--output");
const relayDir = resolve(import.meta.dir, "../..");
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: relayDir,
  encoding: "utf8",
}).trim();
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (...args: string[]) => spawnSync("docker", args, { stdio: "ignore" }).status === 0;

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
  };
}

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
    if (subnets.split(" ").some((value) => value.startsWith(`${match![1]}.${match![2]}.`)))
      taken.push(`docker network ${id}: ${subnets}`);
  }
  const routes = execFileSync("ip", ["-4", "route"], { encoding: "utf8" });
  for (const line of routes.split("\n"))
    if (line.startsWith(`${match![1]}.${match![2]}.`)) taken.push(`route ${line}`);
  return taken;
}

function teardown(): string[] {
  for (const name of [names.rows, names.canary, names.dns]) quiet("rm", "-f", name);
  quiet("network", "rm", names.network);
  quiet("image", "rm", names.image);
  const left = docker("ps", "-a", "--filter", `name=^${prefix}`, "--format", "{{.Names}}")
    .split("\n")
    .concat(
      docker("network", "ls", "--filter", `name=^${prefix}`, "--format", "{{.Name}}").split("\n"),
    )
    .concat(docker("images", "-q", names.image).split("\n"))
    .filter(Boolean);
  return left;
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
const interrupted = () => {
  teardown();
  rmSync(scratch, { recursive: true, force: true });
  process.exit(130);
};
process.once("SIGINT", interrupted);
process.once("SIGTERM", interrupted);
try {
  const existing = teardown();
  if (existing.length)
    throw new Error(
      `lab resources already exist and were not created by this run: ${existing.join(", ")}`,
    );
  const taken = overlaps();
  if (taken.length) throw new Error(`subnet ${subnet} is not free:\n${taken.join("\n")}`);
  writeFileSync(join(scratch, "dns.json"), JSON.stringify(table(), null, 2));
  writeFileSync(
    join(scratch, "resolv.conf"),
    `nameserver ${lab.dns}\noptions timeout:2 attempts:1\n`,
  );
  const bun = binary("bun");
  const node = binary("node");
  const user = `${process.getuid!()}:${process.getgid!()}`;
  // Bun's isolated installs link node_modules into the package cache.
  const cache = execFileSync("bun", ["pm", "cache"], { cwd: root, encoding: "utf8" }).trim();
  // Node's official Linux build links libatomic, which the slim base lacks.
  execFileSync("docker", ["build", "-q", "-t", names.image, "-"], {
    input: `FROM ${IMAGE}\nRUN apt-get update -qq && apt-get install -y -qq --no-install-recommends libatomic1 >/dev/null && rm -rf /var/lib/apt/lists/*\n`,
    stdio: ["pipe", "ignore", "inherit"],
  });
  docker("network", "create", "--internal", "--subnet", subnet, names.network);
  const service = (name: string, ip: string, script: string, ...args: string[]) =>
    docker(
      "run",
      "-d",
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
  const pass = [
    "WAFFLE_RELAY_CONFORMANCE_SERVER",
    "WAFFLE_RELAY_TS_RUNTIME",
    "CONFORMANCE_TRIALS",
  ].flatMap((key) => (process.env[key] ? ["-e", `${key}=${process.env[key]}`] : []));
  const serverBin = process.env.WAFFLE_RELAY_SERVER_BIN;
  const run = spawnSync(
    "docker",
    [
      "run",
      "--rm",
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
      `${node}:/usr/local/bin/node:ro`,
      ...(serverBin
        ? [
            "-v",
            `${serverBin}:/usr/local/bin/waffle-relay-server:ro`,
            "-e",
            "WAFFLE_RELAY_SERVER_BIN=/usr/local/bin/waffle-relay-server",
          ]
        : []),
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
} finally {
  const left = teardown();
  rmSync(scratch, { recursive: true, force: true });
  if (left.length) {
    process.stderr.write(`lab teardown left: ${left.join(", ")}\n`);
    exitCode = 1;
  } else process.stdout.write(`lab teardown clean (${prefix}*); results in ${output}\n`);
}
process.exit(exitCode);
