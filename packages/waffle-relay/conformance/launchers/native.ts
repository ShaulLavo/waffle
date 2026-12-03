// Runs the native relay binary named by WAFFLE_RELAY_SERVER_BIN. It never builds: one package script
// produces the binary and every caller passes its path.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Launcher } from "../launcher.ts";

export function nativeLauncher(): Launcher {
  const binary = process.env.WAFFLE_RELAY_SERVER_BIN;
  if (!binary || !existsSync(binary))
    throw new Error("Set WAFFLE_RELAY_SERVER_BIN to a built native relay binary");
  return {
    kind: "native",
    plan(config, scratch) {
      const file = join(scratch, "relay.json");
      writeFileSync(file, JSON.stringify(config));
      return { command: binary, args: ["serve", "--config", file] };
    },
  };
}
