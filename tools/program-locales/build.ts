import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseWasiTarget } from "../wasi-libc-install.ts";
import { finishProgramLocaleBuild } from "./prepare.ts";

const [program, stableTarget, ...args] = process.argv.slice(2);
assert.ok(program && stableTarget && args.length, "Missing locale Cargo transaction arguments");
const triple = args[args.indexOf("--target") + 1];
assert.ok(args.includes("--target") && triple, "Locale Cargo builds name their WASI target");
const target = parseWasiTarget(triple);
execFileSync("cargo", args, { stdio: "inherit", env: process.env });
finishProgramLocaleBuild(process.env, stableTarget, program, target);
