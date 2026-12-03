// Runs the current TypeScript server under Node, the deployed runtime, from the built package.
// Deleted at cutover (S7) together with the TypeScript server.
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Launcher } from "../launcher.ts";

const dist = resolve(import.meta.dir, "../../dist");

export function typescriptLauncher(): Launcher {
  if (!existsSync(join(dist, "cli-config.js")))
    throw new Error("Build the relay first: bun run --cwd packages/waffle-relay build");
  // WAFFLE_RELAY_TS_RUNTIME=bun reproduces runtime-specific results such as B1; parity runs on Node.
  const runtime = process.env.WAFFLE_RELAY_TS_RUNTIME ?? "node";
  if (runtime !== "node" && runtime !== "bun")
    throw new TypeError("WAFFLE_RELAY_TS_RUNTIME is node or bun");
  return {
    kind: "typescript",
    plan(config, scratch) {
      // The TypeScript config parser rejects unknown fields, so the diagnostics address travels on argv.
      const { diagnostics, ...serve } = config;
      const file = join(scratch, "relay.json");
      writeFileSync(file, JSON.stringify(serve));
      return {
        command: runtime,
        args: [
          join(import.meta.dir, "typescript-server.ts"),
          dist,
          file,
          diagnostics?.host ?? "127.0.0.1",
        ],
      };
    },
  };
}
