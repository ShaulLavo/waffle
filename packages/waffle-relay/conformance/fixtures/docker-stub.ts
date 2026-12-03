#!/usr/bin/env bun
// A docker stand-in for meta/lab.test.ts. It logs every call to $STUB_DIR/log and keeps one file
// per resource in $STUB_DIR/state, so inspect, create and rm agree. $STUB_EXISTING (comma names)
// starts as existing. $STUB_FAIL names a call ("network create") that fails with $STUB_FAIL_MSG.
// $STUB_HANG names a call that blocks until a signal.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const dir = process.env.STUB_DIR!;
const state = join(dir, "state");
mkdirSync(state, { recursive: true });
const args = process.argv.slice(2);
appendFileSync(join(dir, "log"), args.join(" ") + "\n");
const file = (name: string) => join(state, encodeURIComponent(name));
for (const name of (process.env.STUB_EXISTING ?? "").split(",").filter(Boolean))
  if (!existsSync(file(`seeded:${name}`))) {
    writeFileSync(file(`seeded:${name}`), "");
    writeFileSync(file(name), "");
  }

const call = `${args[0]} ${args[1]}`;
if (process.env.STUB_FAIL && call === process.env.STUB_FAIL) {
  process.stderr.write(`${process.env.STUB_FAIL_MSG ?? "stub failure"}\n`);
  process.exit(1);
}
if (process.env.STUB_HANG && call === process.env.STUB_HANG) {
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => {}, 1000);
} else run();

function nameAfter(flag: string): string {
  return args[args.indexOf(flag) + 1]!;
}

function run(): void {
  const verb = args[0];
  if (args[1] === "inspect") process.exit(existsSync(file(args[2]!)) ? 0 : 1);
  if (verb === "network" && args[1] === "ls") return;
  if (verb === "build") {
    readFileSync(0);
    writeFileSync(file(nameAfter("-t")), "");
    return;
  }
  if (verb === "network" && args[1] === "create") {
    writeFileSync(file(args.at(-1)!), "");
    return;
  }
  if (verb === "run") {
    if (!args.includes("--rm")) writeFileSync(file(nameAfter("--name")), "");
    process.stdout.write("stub-id\n");
    return;
  }
  if (verb === "logs") {
    process.stdout.write('{"ready":true}\n');
    return;
  }
  if (verb === "rm") {
    rmSync(file(args.at(-1)!), { force: true });
    return;
  }
  if ((verb === "network" || verb === "image") && args[1] === "rm") {
    rmSync(file(args[2]!), { force: true });
    return;
  }
  process.stderr.write(`docker stub: unhandled ${args.join(" ")}\n`);
  process.exit(2);
}
