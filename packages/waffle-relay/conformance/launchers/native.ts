// Runs the native relay server. It never builds: one package script produces the binary and every
// caller passes its path in WAFFLE_RELAY_SERVER_BIN. WAFFLE_RELAY_SERVER_IMAGE runs a built image
// instead (the candidate image gate): the container shares the host network, runs as this user so
// the 0600 secret file stays readable, and is removed by name when the row stops it. Signals go to the
// server's own process, never through the Docker CLI's signal proxy: a proxied kill that races the
// container's exit can stay pending in the daemon and hold the CLI open long after the server exited.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Launcher } from "../launcher.ts";

export function nativeLauncher(): Launcher {
  const image = process.env.WAFFLE_RELAY_SERVER_IMAGE;
  if (image) return imageLauncher(image);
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

function imageLauncher(image: string): Launcher {
  const prefix = process.env.CONFORMANCE_CONTAINER_PREFIX ?? "relay-conformance-";
  return {
    kind: "native",
    plan(config, scratch) {
      const file = join(scratch, "relay.json");
      writeFileSync(file, JSON.stringify(config));
      const name = `${prefix}${randomBytes(6).toString("hex")}`;
      const user = `${process.getuid!()}:${process.getgid!()}`;
      let pid: number | undefined;
      return {
        command: "docker",
        args: [
          "run",
          "--rm",
          "--sig-proxy=false",
          "--name",
          name,
          "--network",
          "host",
          "--user",
          user,
          "-v",
          `${scratch}:${scratch}:ro`,
          image,
          "serve",
          "--config",
          file,
        ],
        cleanup: () => void spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" }),
        signal: (signal) => {
          pid ??= containerPid(name);
          if (pid) process.kill(pid, signal);
        },
      };
    },
  };
}

/** The host PID of the container's server, or 0 once it has stopped. It runs as this user, so this
 * process may signal it. */
function containerPid(name: string): number {
  const inspect = spawnSync("docker", ["inspect", "--format", "{{.State.Pid}}", name], {
    encoding: "utf8",
  });
  return Number(inspect.stdout.trim()) || 0;
}
