// The one producer of the native relay binary. Builds `server/` with `cargo build --release
// --locked` and prints the binary's absolute path on stdout; Cargo's output goes to stderr.
//   bun scripts/build-server.ts [--target <triple>]
// CI, the conformance launcher and the Safari runner all call this script.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const server = resolve(import.meta.dir, "../server");

export function serverBinaryPath(target: string | undefined, env = process.env): string {
  const targetDir = env.CARGO_TARGET_DIR
    ? resolve(env.CARGO_TARGET_DIR)
    : resolve(server, "target");
  return target
    ? resolve(targetDir, target, "release", "waffle-relay")
    : resolve(targetDir, "release", "waffle-relay");
}

function targetArgument(args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined;
  if (args.length === 2 && args[0] === "--target" && args[1]) return args[1];
  throw new Error("Usage: bun scripts/build-server.ts [--target <triple>]");
}

export function buildServer(args: readonly string[]): string {
  const target = targetArgument(args);
  const cargo = ["build", "--release", "--locked", ...(target ? ["--target", target] : [])];
  const result = spawnSync("cargo", cargo, {
    cwd: server,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo build exited with ${result.status}`);
  const binary = serverBinaryPath(target);
  if (!existsSync(binary)) throw new Error(`cargo did not produce ${binary}`);
  return binary;
}

if (import.meta.main) {
  try {
    process.stdout.write(`${buildServer(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
