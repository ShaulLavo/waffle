// Runs the native relay server. It never builds: one package script produces the binary and every
// caller passes its path in WAFFLE_RELAY_SERVER_BIN. WAFFLE_RELAY_SERVER_IMAGE runs a built image
// instead (the candidate image gate): the container shares the host network and runs as this user so
// the 0600 secret file stays readable. Signals go through `docker kill` to the container ID, never
// through the CLI's signal proxy (a proxied kill that races the container's exit can stay pending in
// the daemon and hold the CLI open) and never to a cached host PID. The row's stop removes the
// container and keeps owning it until the daemon confirms the removal.
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExitStatus, Launcher } from "../launcher.ts";

export function nativeLauncher(): Launcher {
  const image = process.env.WAFFLE_RELAY_SERVER_IMAGE;
  const binary = process.env.WAFFLE_RELAY_SERVER_BIN;
  // Either setting can come from a parent process or an automatically loaded .env file, so a run
  // that sees both cannot tell which one its caller meant.
  if (image && binary)
    throw new Error(
      "Set only one of WAFFLE_RELAY_SERVER_BIN or WAFFLE_RELAY_SERVER_IMAGE; both are set",
    );
  if (image) return imageLauncher(image);
  return binaryLauncher(binary);
}

export function binaryLauncher(binary: string | undefined): Launcher {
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

/** Runs one Docker CLI command to completion, bounded; meta tests substitute a stub. */
export type DockerCommand = (args: readonly string[]) => {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

const DOCKER_MS = 30_000;

const docker: DockerCommand = (args) => {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: DOCKER_MS });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr || String(result.error ?? ""),
  };
};

function inspectPid(run: DockerCommand, container: string): number {
  const result = run(["inspect", "--format", "{{.State.Pid}}", container]);
  if (result.status !== 0)
    throw new Error(`docker inspect ${container} failed: ${result.stderr.trim()}`);
  const pid = Number(result.stdout.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(`docker inspect ${container} returned no running relay PID`);
  return pid;
}

export interface ImageLauncher extends Launcher {
  /** Containers this launcher started and the daemon has not yet confirmed removed. */
  readonly live: ReadonlySet<string>;
}

export function imageLauncher(image: string, run: DockerCommand = docker): ImageLauncher {
  const prefix = process.env.CONFORMANCE_CONTAINER_PREFIX ?? "relay-conformance-";
  // A run that ends before a row's teardown finishes (the harness's fatal path) removes what is
  // left on exit, since the CLI no longer forwards a signal to it.
  const live = new Set<string>();
  process.once("exit", () => {
    if (live.size) run(["rm", "-f"].concat(Array.from(live)));
  });
  return {
    kind: "native",
    live,
    plan(config, scratch) {
      const file = join(scratch, "relay.json");
      writeFileSync(file, JSON.stringify(config));
      const name = `${prefix}${randomBytes(6).toString("hex")}`;
      const cidfile = join(scratch, "container-id");
      const user = `${process.getuid!()}:${process.getgid!()}`;
      // The daemon's own ID for the container, once `docker run` has created it.
      const container = () => (existsSync(cidfile) ? readFileSync(cidfile, "utf8").trim() : name);
      live.add(name);
      return {
        command: "docker",
        args: [
          "run",
          "--rm",
          "--init=false",
          "--sig-proxy=false",
          "--cidfile",
          cidfile,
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
        // The image's entrypoint is the relay, so the container PID is the process to sample.
        measurementPid: () => inspectPid(run, container()),
        // The daemon signals the container's own process: a stopped container is reported, never
        // a host process that reused its PID.
        signal: (signal) => {
          const result = run(["kill", "--signal", signal, container()]);
          if (result.status === 0 || /is not running|No such container/i.test(result.stderr))
            return;
          throw new Error(`docker kill --signal ${signal} ${name} failed: ${result.stderr.trim()}`);
        },
        // Ownership ends only when the daemon confirms the container is gone.
        cleanup: () => {
          const result = run(["rm", "-f", container()]);
          if (result.status !== 0 && !/No such container/i.test(result.stderr))
            throw new Error(`container ${name} was not removed: ${result.stderr.trim()}`);
          live.delete(name);
        },
        status: serverStatus,
      };
    },
  };
}

/** `docker run` exits 128 + n when the server dies of signal n. */
function serverStatus(exit: ExitStatus): ExitStatus {
  const signal = (exit.code ?? 0) > 128 ? signalName(exit.code! - 128) : undefined;
  return signal ? { code: null, signal } : exit;
}

function signalName(number: number): NodeJS.Signals | undefined {
  const names = Object.keys(constants.signals) as NodeJS.Signals[];
  return names.find((name) => constants.signals[name] === number);
}
