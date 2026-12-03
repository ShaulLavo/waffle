#!/usr/bin/env bun
// A docker stand-in for meta/lab.test.ts. It logs every call to $STUB_DIR/log and keeps its
// resources in $STUB_DIR/state.json (kind, name, ID, labels), so inspect, create, list and rm agree.
//   STUB_EXISTING  comma kind:name pairs that exist from the start, owned by another run
//   STUB_OWNED     comma kind:name@owner entries that exist from the start with that owner label
//   STUB_NETWORKS  comma name=subnet networks of another run that exist from the start; only these
//                  appear in an unfiltered `network ls`, and `network inspect` prints their subnet
//   STUB_RACE      comma kind:name pairs another run creates just before this run's create of the
//                  same name, which then fails with a name conflict (a race after preflight)
//   STUB_FAIL      `;`-separated `prefix::message` pairs ("run -d::stub: no run"): a call whose
//                  arguments start with the prefix fails with its message and creates nothing
//   STUB_HANG      a call that blocks until a signal
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Resource {
  readonly kind: "container" | "network" | "image";
  readonly name: string;
  readonly id: string;
  readonly labels: readonly string[];
  readonly subnet?: string;
}

const dir = process.env.STUB_DIR!;
const file = join(dir, "state.json");
const args = process.argv.slice(2);
appendFileSync(join(dir, "log"), args.join(" ") + "\n");
const pairs = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .filter(Boolean)
    .map((pair) => pair.split(/:(.*)/s) as [Resource["kind"], string]);
const foreign = (kind: Resource["kind"], name: string): Resource => ({
  kind,
  name,
  id: `foreign-${kind}-${name}`,
  labels: ["relay-conformance.run=another"],
});
const owned = (entry: string): Resource => {
  const [pair, owner] = entry.split("@") as [string, string];
  const [kind, name] = pair.split(/:(.*)/s) as [Resource["kind"], string];
  return {
    kind,
    name,
    id: `owned-${kind}-${name}`,
    labels: [`relay-conformance.run=old`, `relay-conformance.owner=${owner}`],
  };
};
const state: Resource[] = existsSync(file)
  ? JSON.parse(readFileSync(file, "utf8"))
  : pairs(process.env.STUB_EXISTING)
      .map(([kind, name]) => foreign(kind, name))
      .concat((process.env.STUB_OWNED ?? "").split(",").filter(Boolean).map(owned))
      .concat(
        (process.env.STUB_NETWORKS ?? "")
          .split(",")
          .filter(Boolean)
          .map((entry) => {
            const [name, subnet] = entry.split("=") as [string, string];
            return { ...foreign("network", name), subnet };
          }),
      );
const save = () => writeFileSync(file, JSON.stringify(state));
save();

const call = `${args[0]} ${args[1]}`;
const line = args.join(" ");
const failing = new Map(
  (process.env.STUB_FAIL ?? "")
    .split(";")
    .filter(Boolean)
    .map((entry) => entry.split(/::(.*)/s) as [string, string]),
);
for (const [prefix, message] of failing)
  if (line.startsWith(prefix)) {
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
if (process.env.STUB_HANG && call === process.env.STUB_HANG) {
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => {}, 1000);
} else run();

function flag(name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function flags(name: string): string[] {
  return args.flatMap((value, index) => (args[index - 1] === name ? [value] : []));
}

function find(ref: string): Resource | undefined {
  return state.find((entry) => entry.name === ref || entry.id === ref);
}

function create(kind: Resource["kind"], name: string): void {
  const raced = pairs(process.env.STUB_RACE).some(([k, n]) => k === kind && n === name);
  if (raced && !find(name)) state.push(foreign(kind, name));
  if (find(name)) {
    save();
    process.stderr.write(
      `Error response from daemon: Conflict. The name "${name}" is already in use\n`,
    );
    process.exit(1);
  }
  const id = `id-${kind}-${name}`;
  state.push({ kind, name, id, labels: flags("--label") });
  save();
  process.stdout.write(id + "\n");
}

function remove(ref: string): void {
  const index = state.findIndex((entry) => entry.name === ref || entry.id === ref);
  if (index >= 0) state.splice(index, 1);
  save();
}

/** `label=key` matches any value of that key; `label=key=value` matches exactly. */
function matches(entry: Resource, filter: string): boolean {
  const wanted = filter.replace(/^label=/, "");
  if (wanted.includes("=")) return entry.labels.includes(wanted);
  return entry.labels.some((label) => label.startsWith(`${wanted}=`));
}

function list(kind: Resource["kind"]): void {
  const filter = flag("--filter");
  // Unfiltered, only networks with a subnet are listed: the subnet check reads those.
  if (!filter) {
    for (const entry of state)
      if (entry.kind === kind && entry.subnet) process.stdout.write(entry.id + "\n");
    return;
  }
  for (const entry of state)
    if (entry.kind === kind && matches(entry, filter)) process.stdout.write(entry.id + "\n");
}

/** `inspect`: exit 1 when missing; with --format, print the subnet or the owner label's value. */
function inspect(kind: string): void {
  // The reference is the one argument that is neither --format nor its value, in either order.
  const rest = args.slice(2);
  const at = rest.indexOf("--format");
  const ref = rest.find((_, index) => at < 0 || (index !== at && index !== at + 1))!;
  const found = find(ref);
  if (found?.kind !== kind) process.exit(1);
  if (!flag("--format")) process.exit(0);
  if (flag("--format")!.includes(".IPAM"))
    return void process.stdout.write(`${found.subnet ?? ""}\n`);
  const owner = found.labels.find((label) => label.startsWith("relay-conformance.owner="));
  process.stdout.write((owner?.slice("relay-conformance.owner=".length) ?? "") + "\n");
}

function run(): void {
  const [verb, sub] = args;
  if (sub === "inspect") return inspect(verb === "container" ? "container" : verb!);
  if (verb === "network" && sub === "ls") return list("network");
  if (verb === "image" && sub === "ls") return list("image");
  if (verb === "ps") return list("container");
  if (verb === "build") {
    readFileSync(0);
    return create("image", flag("-t")!);
  }
  if (verb === "network" && sub === "create") return create("network", args.at(-1)!);
  if (verb === "run" && args.includes("--rm")) return;
  if (verb === "run") return create("container", flag("--name")!);
  if (verb === "logs") return void process.stdout.write('{"ready":true}\n');
  if (verb === "rm") return remove(args.at(-1)!);
  if ((verb === "network" || verb === "image") && sub === "rm") return remove(args[2]!);
  process.stderr.write(`docker stub: unhandled ${args.join(" ")}\n`);
  process.exit(2);
}
