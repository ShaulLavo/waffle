#!/usr/bin/env bun
// A docker stand-in for meta/lab.test.ts. It logs every call to $STUB_DIR/log and keeps its
// resources in $STUB_DIR/state.json (kind, name, ID, label), so inspect, create, list and rm agree.
//   STUB_EXISTING  comma kind:name pairs that exist from the start, owned by another run
//   STUB_RACE      comma kind:name pairs another run creates just before this run's create of the
//                  same name, which then fails with a name conflict (a race after preflight)
//   STUB_FAIL      `;`-separated `call=message` pairs ("run -d=stub: no run"): each call fails with
//                  its message and creates nothing
//   STUB_HANG      a call that blocks until a signal
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Resource {
  readonly kind: "container" | "network" | "image";
  readonly name: string;
  readonly id: string;
  readonly label: string;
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
  label: "relay-conformance.run=another",
});
const state: Resource[] = existsSync(file)
  ? JSON.parse(readFileSync(file, "utf8"))
  : pairs(process.env.STUB_EXISTING).map(([kind, name]) => foreign(kind, name));
const save = () => writeFileSync(file, JSON.stringify(state));
save();

const call = `${args[0]} ${args[1]}`;
const failing = new Map(
  (process.env.STUB_FAIL ?? "")
    .split(";")
    .filter(Boolean)
    .map((entry) => entry.split(/=(.*)/s) as [string, string]),
);
if (failing.has(call)) {
  process.stderr.write(`${failing.get(call)}\n`);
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
  state.push({ kind, name, id, label: flag("--label") ?? "" });
  save();
  process.stdout.write(id + "\n");
}

function remove(ref: string): void {
  const index = state.findIndex((entry) => entry.name === ref || entry.id === ref);
  if (index >= 0) state.splice(index, 1);
  save();
}

function list(kind: Resource["kind"]): void {
  const filter = flag("--filter");
  // Unfiltered `network ls` lists nothing, so the subnet check sees no networks.
  if (!filter) return;
  const label = filter.replace(/^label=/, "");
  for (const entry of state)
    if (entry.kind === kind && entry.label === label) process.stdout.write(entry.id + "\n");
}

function run(): void {
  const [verb, sub] = args;
  if (sub === "inspect") process.exit(find(args[2]!)?.kind === verb ? 0 : 1);
  if (verb === "network" && sub === "ls") return list("network");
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
