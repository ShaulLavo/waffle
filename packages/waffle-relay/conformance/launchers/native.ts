// Runs the native relay server. It never builds: one package script produces the binary and every
// caller passes its path in WAFFLE_RELAY_SERVER_BIN. WAFFLE_RELAY_SERVER_IMAGE runs a built image
// instead (the candidate image gate): the container shares the host network and runs as this user so
// the 0600 secret file stays readable. Signals go through `docker kill` to the container ID, never
// through the CLI's signal proxy (a proxied kill that races the container's exit can stay pending in
// the daemon and hold the CLI open) and never to a cached host PID; before the container exists a
// signal fails, so the stop kills the CLI at once instead of waiting for it. The row's stop removes
// the container and fails unless the daemon confirms the removal. Every container carries this
// process's run and owner labels (support/docker-labels.ts), so a container the daemon created
// after its row gave up on it is still removed: by conformance/run.ts, which removes the command's
// owner label once it exits however it ended, and by this process's exit sweep of its run label,
// which Bun runs only on an explicit process.exit (the harness's fatal path) and covers runs
// outside the wrapper that end that way.
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExitStatus, Launcher } from "../launcher.ts";
import { ownerLabel, runLabel } from "../support/docker-labels.ts";

export function nativeLauncher(): Launcher {
  const image = process.env.WAFFLE_RELAY_SERVER_IMAGE;
  const binary = process.env.WAFFLE_RELAY_SERVER_BIN;
  // Either setting can come from a parent process or an automatically loaded .env file, so a run
  // that sees both cannot tell which one its caller meant.
  if (image && binary)
    throw new Error(
      "Set only one of WAFFLE_RELAY_SERVER_BIN or WAFFLE_RELAY_SERVER_IMAGE; both are set",
    );
  if (!image) return binaryLauncher(binary);
  // One launcher per image for the whole process: one run label and one exit sweep.
  let launcher = imageLaunchers.get(image);
  if (!launcher) imageLaunchers.set(image, (launcher = imageLauncher(image)));
  return launcher;
}

const imageLaunchers = new Map<string, ImageLauncher>();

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

/** Runs `cli` (the Docker CLI) with a cap. */
function dockerCommand(cli: string): DockerCommand {
  return (args) => {
    const result = spawnSync(cli, args, { encoding: "utf8", timeout: DOCKER_MS });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr || String(result.error ?? ""),
    };
  };
}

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
  /** The label on every container this launcher creates, as `key=value`. */
  readonly label: string;
  /**
   * Removes every container carrying this launcher's label, including one the daemon created
   * after its row had already given up on it. Returns the IDs it removed. Runs on process.exit.
   */
  sweep(): string[];
}

export interface ImageLauncherOptions {
  /** Runs the synchronous Docker commands (kill, rm, inspect, ps). Defaults to the `cli`. */
  readonly run?: DockerCommand;
  /** The Docker CLI that runs each server. Defaults to `docker` on PATH. */
  readonly cli?: string;
}

/** The daemon's answers to a signal or a removal for a container that is gone or stopped. */
const GONE = /No such container/i;
/** A whole container ID as `docker run --cidfile` writes it. */
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const STOPPED = /is not running/i;

export function imageLauncher(image: string, options: ImageLauncherOptions = {}): ImageLauncher {
  const prefix = process.env.CONFORMANCE_CONTAINER_PREFIX ?? "relay-conformance-";
  const cli = options.cli ?? "docker";
  const run = options.run ?? dockerCommand(cli);
  const label = runLabel(randomBytes(6).toString("hex"));
  let sweepsAtExit = false;
  const sweep = () => {
    const listed = run(["ps", "-aq", "--filter", `label=${label}`]);
    if (listed.status !== 0)
      throw new Error(`docker ps for ${label} failed: ${listed.stderr.trim()}`);
    const ids = listed.stdout.split("\n").filter(Boolean);
    if (ids.length) run(["rm", "-f"].concat(ids));
    return ids;
  };
  return {
    kind: "native",
    label,
    sweep,
    plan(config, scratch) {
      // A run that ends before a row's teardown finishes (the harness's fatal path), or a container
      // the daemon created after its launch was abandoned, is removed on exit by this run's label.
      // Bun runs exit handlers only on process.exit; conformance/run.ts covers every other end.
      if (!sweepsAtExit) process.once("exit", () => attempt(sweep));
      sweepsAtExit = true;
      const file = join(scratch, "relay.json");
      writeFileSync(file, JSON.stringify(config));
      const name = `${prefix}${randomBytes(6).toString("hex")}`;
      const cidfile = join(scratch, "container-id");
      const user = `${process.getuid!()}:${process.getgid!()}`;
      // `docker run` creates the cidfile empty when it starts and writes the daemon's ID for the
      // container once the daemon has created it. Until a whole ID is there, the name stands in.
      const container = () => {
        const id = existsSync(cidfile) ? readFileSync(cidfile, "utf8").trim() : "";
        return CONTAINER_ID.test(id) ? id : name;
      };
      return {
        command: cli,
        args: [
          "run",
          "--rm",
          "--init=false",
          "--sig-proxy=false",
          "--cidfile",
          cidfile,
          "--name",
          name,
          "--label",
          label,
          "--label",
          ownerLabel(),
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
        // a host process that reused its PID. Before `docker run` has created the container there
        // is nothing to signal, so delivery fails and the stop kills the CLI at once.
        signal: (signal) => {
          // One read: a cidfile written during the kill cannot change what this kill named.
          const target = container();
          const result = run(["kill", "--signal", signal, target]);
          if (result.status === 0) return;
          const byId = target !== name;
          if (byId && (GONE.test(result.stderr) || STOPPED.test(result.stderr))) return;
          const why = byId ? result.stderr.trim() : "the container is not created yet";
          throw new Error(`docker kill --signal ${signal} ${name} failed: ${why}`);
        },
        // The row's own removal. A container the daemon creates later still carries the run label.
        cleanup: () => {
          const result = run(["rm", "-f", container()]);
          if (result.status !== 0 && !GONE.test(result.stderr))
            throw new Error(`container ${name} was not removed: ${result.stderr.trim()}`);
        },
        status: serverStatus,
      };
    },
  };
}

/** Runs `fn` where nothing can report a failure (an exit handler). */
function attempt(fn: () => unknown): void {
  try {
    fn();
  } catch {}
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
