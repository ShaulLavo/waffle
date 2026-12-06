// The one producer of the native relay binary. Builds `server/` with `cargo build --release
// --locked` and prints the binary's absolute path on stdout; Cargo's output goes to stderr.
//   bun scripts/build-server.ts [--target <triple>]
// CI, the conformance launcher and the Safari runner all call this script.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const server = resolve(import.meta.dir, "../server");

export interface CargoBuild {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly binary: string;
}

/**
 * The exact Cargo invocation and the binary path it produces. A relative `CARGO_TARGET_DIR` is
 * resolved once, from the caller's directory, and Cargo receives that absolute path, so Cargo
 * (which runs in `server/`) and the output check share one base.
 */
export function cargoBuild(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  caller = process.cwd(),
): CargoBuild {
  const target = targetArgument(args);
  const targetDir = env.CARGO_TARGET_DIR
    ? resolve(caller, env.CARGO_TARGET_DIR)
    : resolve(server, "target");
  return {
    cwd: server,
    args: ["build", "--release", "--locked"].concat(target ? ["--target", target] : []),
    env: { ...env, CARGO_TARGET_DIR: targetDir },
    binary: resolve(targetDir, target ?? "", "release", "waffle-relay"),
  };
}

function targetArgument(args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined;
  if (args.length === 2 && args[0] === "--target" && args[1]) return args[1];
  throw new Error("Usage: bun scripts/build-server.ts [--target <triple>]");
}

export function buildServer(args: readonly string[]): string {
  const build = cargoBuild(args);
  const result = spawnSync("cargo", build.args, {
    cwd: build.cwd,
    env: build.env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo build exited with ${result.status}`);
  if (!existsSync(build.binary)) throw new Error(`cargo did not produce ${build.binary}`);
  return build.binary;
}

/** Local test entry points reuse the supplied artifact or build once with the package producer. */
export function relayServerBinary(): string {
  return (process.env.WAFFLE_RELAY_SERVER_BIN ??= buildServer([]));
}

if (import.meta.main) {
  try {
    process.stdout.write(`${buildServer(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
