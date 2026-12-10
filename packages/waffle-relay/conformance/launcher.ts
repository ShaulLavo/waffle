// Launches a relay server for one row and owns its process, scratch files and teardown.
import { refuseLate, Tracked, waitFor, type Owner } from "./support/ownership.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createSocket } from "node:dgram";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Diagnostics,
  LogEvent,
  ReadyLine,
  ServerConfig,
  Destination,
  Limits,
} from "./contract.ts";
import { nativeLauncher } from "./launchers/native.ts";

export interface SpawnPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Runs once the process has exited, however it stopped (a container left by a killed CLI). */
  readonly cleanup?: () => void;
  /** Delivers a signal to the server itself when `command` is a wrapper such as a container CLI. */
  readonly signal?: (name: NodeJS.Signals) => void;
  /** Maps the wrapper's exit to the server's own. */
  readonly status?: (exit: ExitStatus) => ExitStatus;
  /** Resolves the server's host PID when the spawned process is a wrapper. */
  readonly measurementPid?: () => number;
}

export interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface Launcher {
  readonly kind: "native";
  /** Turns the contract config into a process. Writes any server-specific files under `scratch`. */
  plan(config: ServerConfig, scratch: string): SpawnPlan;
}

export interface ServerSpec {
  readonly destinations: readonly Destination[];
  readonly limits?: Limits;
  readonly origins?: readonly string[];
  readonly issuer?: {
    readonly ttlSeconds: number;
    readonly destinations: readonly { host: string; port: number }[];
    readonly udp?: readonly { host: string; port: number }[];
  };
  /** Numeric nameservers in place of the system resolver (the DNS rows' loopback fixture). */
  readonly nameservers?: readonly { host: string; port: number }[];
  /** `dns.public`. */
  readonly publicDns?: boolean;
  /** Enables the WebTransport listener, with optional overrides for browser rows. */
  readonly webtransport?: boolean | Omit<NonNullable<ServerConfig["tcp"]["webtransport"]>, "bind">;
  /** Overrides the generated secret (vectors and mismatch rows). */
  readonly tokenSecret?: string;
}

export const ORIGIN = "http://127.0.0.1:43912";
const READY_MS = 20_000;
/** Drain (5 s) plus the WebTransport close budget (12 s) plus margin. */
const STOP_MS = 25_000;
/** How long a SIGKILLed server may take to exit. */
const KILL_MS = 5_000;
/** How long a server's output may take to drain after it exited. */
const DRAIN_MS = 5_000;
/** How much of a server's stderr a hang report quotes. */
const STDERR_TAIL = 400;

export interface RunningServer {
  readonly kind: "native";
  /** The spawned process, which may be a wrapper. */
  readonly pid: number;
  /** The server process to sample for CPU and RSS. Call after readiness. */
  measurementPid(): number;
  readonly origin: string;
  readonly secret: string;
  readonly issuerCredential: string | undefined;
  /** HTTP root, `http://127.0.0.1:<port>/`. */
  readonly endpoint: string;
  readonly ready: ReadyLine;
  readonly logs: readonly LogEvent[];
  readonly stdout: () => string;
  readonly stderr: () => string;
  diagnostics(): Promise<Diagnostics>;
  /** Waits until a predicate over the diagnostics holds, or fails with the last snapshot. */
  until(
    predicate: (value: Diagnostics) => boolean,
    ms?: number,
    label?: string,
  ): Promise<Diagnostics>;
  /** Waits until a predicate over the log holds. */
  untilLog(
    predicate: (logs: readonly LogEvent[]) => boolean,
    ms?: number,
    label?: string,
  ): Promise<void>;
  signal(name: NodeJS.Signals): void;
  /**
   * Sends SIGTERM (or `signal`), waits for exit under a hang cap and checks that ports were
   * released. The exit status must equal `expected`: by default exit 0 for a graceful stop and death
   * by SIGKILL for a SIGKILL stop.
   * Anything else (a crash, a nonzero exit) fails the stop, and an accepted stop still fails when a
   * reported port is not released.
   */
  stop(signal?: NodeJS.Signals, expected?: ExitStatus): Promise<ExitStatus>;
  readonly exited: Promise<ExitStatus>;
}

export interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** The status a stop by `signal` must end with unless a row expects another. */
export function cleanExit(signal: NodeJS.Signals): ExitStatus {
  return signal === "SIGKILL" ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null };
}

export function scratchRoot(): string {
  return process.env.CONFORMANCE_SCRATCH_ROOT ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir());
}

const running = new Tracked<RunningServer>("server");

/** Starts a server for `spec`. Every started server must be stopped; `stopAll` enforces it. */
export function launch(spec: ServerSpec): Promise<RunningServer> {
  return launchWith(spec, nativeLauncher());
}

/** `launch` with a given launcher (meta tests use stub launchers). */
export async function launchWith(spec: ServerSpec, launcher: Launcher): Promise<RunningServer> {
  refuseLate("server");
  const kind = launcher.kind;
  const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-"));
  const secret = spec.tokenSecret ?? randomBytes(32).toString("hex");
  const issuerCredential = spec.issuer ? `issuer-${randomBytes(24).toString("hex")}` : undefined;
  writeFileSync(join(scratch, "token-secret"), secret, { mode: 0o600 });
  if (issuerCredential) writeFileSync(join(scratch, "issuer"), issuerCredential, { mode: 0o600 });
  const origins = spec.origins ?? [ORIGIN];
  const config: ServerConfig = {
    listen: { host: "127.0.0.1", port: 0 },
    allowedOrigins: origins,
    tcp: {
      tokenSecretFile: join(scratch, "token-secret"),
      destinations: spec.destinations,
      ...(spec.limits ? { limits: spec.limits } : {}),
      ...(spec.issuer && issuerCredential
        ? { issuer: { credentialFile: join(scratch, "issuer"), ...spec.issuer } }
        : {}),
      ...(spec.nameservers ? { resolver: { nameservers: spec.nameservers } } : {}),
      ...(spec.webtransport
        ? {
            webtransport: {
              bind: { host: "127.0.0.1", port: 0 },
              ...(typeof spec.webtransport === "object" ? spec.webtransport : {}),
            },
          }
        : {}),
    },
    diagnostics: { host: "127.0.0.1", port: 0 },
    ...(spec.publicDns === undefined ? {} : { dns: { public: spec.publicDns } }),
  };
  const plan = launcher.plan(config, scratch);
  const child = spawn(plan.command, plan.args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...plan.env },
  });
  return attach(kind, child, scratch, origins[0]!, secret, issuerCredential, plan);
}

/** Kills the servers `owner` left running (all servers without an owner) and names them. */
export async function stopAll(owner?: Owner): Promise<string[]> {
  const leaked = running.take(owner);
  await Promise.allSettled(leaked.map((server) => server.stop("SIGKILL")));
  return leaked.map((server) => server.endpoint || `pid ${server.pid}`);
}

function attach(
  kind: "native",
  child: ChildProcess,
  scratch: string,
  origin: string,
  secret: string,
  issuerCredential: string | undefined,
  plan: Pick<SpawnPlan, "command" | "cleanup" | "signal" | "status" | "measurementPid">,
): Promise<RunningServer> {
  const pid = child.pid ?? 0;
  const cleanup = plan.cleanup ?? (() => {});
  const deliver = plan.signal ?? ((name: NodeJS.Signals) => void child.kill(name));
  const logs: LogEvent[] = [];
  let out = "";
  let err = "";
  let pending = "";
  const readyLine = Promise.withResolvers<ReadyLine>();
  // A server created after its row ended is killed at registration, before anyone awaits this.
  void readyLine.promise.catch(() => {});
  const status = plan.status ?? ((exit: ExitStatus) => exit);
  // The server process's own exit, and the end of its output: `close` fires once every pipe it
  // shared has closed, so a stopped server's log is complete. A process it started can hold the
  // pipes past its exit, so the two are waited for, and bounded, apart.
  const exit = Promise.withResolvers<ExitStatus>();
  const exited = exit.promise;
  child.once("exit", (code, signal) => exit.resolve(status({ code, signal })));
  // A process that never started (a missing or non-executable binary) emits `error` and `close`,
  // never `exit`: startup fails with the cause, and the stop that follows finds it already ended.
  // A later `error` (a failed signal delivery) is kept with the server's stderr.
  child.on("error", (error) => {
    if (child.pid !== undefined) {
      err += `${error.message}\n`;
      return;
    }
    readyLine.reject(new Error(`server failed to start ${plan.command}: ${error.message}`));
    exit.resolve({ code: null, signal: null });
  });
  const drained = new Promise<true>((resolve) => child.once("close", () => resolve(true)));
  void exited.then((status) =>
    readyLine.reject(
      new Error(`server exited before ready (${JSON.stringify(status)}): ${err.trim()}`),
    ),
  );
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => {
    err += text;
  });
  child.stdout!.on("data", (text: string) => {
    out += text;
    pending += text;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (!value || typeof value !== "object") continue;
      const event = (value as { event?: unknown }).event;
      if (event === "ready") readyLine.resolve(value as ReadyLine);
      else if (
        event === "open" ||
        event === "close" ||
        event === "denied" ||
        event === "session-idle"
      )
        logs.push(value as LogEvent);
    }
  });
  const timer = setTimeout(
    () => readyLine.reject(new Error("server not ready within 20 s")),
    READY_MS,
  );
  let stopped: Promise<ExitStatus> | undefined;
  const server = {
    kind,
    origin,
    secret,
    issuerCredential,
    endpoint: "",
    pid,
    measurementPid: plan.measurementPid ?? (() => pid),
    ready: undefined as unknown as ReadyLine,
    logs,
    stdout: () => out,
    stderr: () => err,
    exited,
    async diagnostics(): Promise<Diagnostics> {
      const { host, port } = server.ready.diagnostics;
      const response = await fetch(`http://${host}:${port}/diagnostics`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`diagnostics ${response.status}`);
      return (await response.json()) as Diagnostics;
    },
    until(
      predicate: (value: Diagnostics) => boolean,
      ms = 5000,
      label = "diagnostics condition",
    ) {
      return waitFor(`server.until: ${label}`, async () => {
        const end = performance.now() + ms;
        let last: Diagnostics | undefined;
        for (;;) {
          last = await server.diagnostics();
          if (predicate(last)) return last;
          if (performance.now() > end)
            throw new Error(`${label} not reached in ${ms} ms: ${JSON.stringify(last)}`);
          await Bun.sleep(5);
        }
      });
    },
    untilLog(
      predicate: (value: readonly LogEvent[]) => boolean,
      ms = 5000,
      label = "log condition",
    ) {
      return waitFor(`server.untilLog: ${label}`, async () => {
        const end = performance.now() + ms;
        while (!predicate(logs)) {
          if (performance.now() > end)
            throw new Error(`${label} not reached in ${ms} ms: ${JSON.stringify(logs)}`);
          await Bun.sleep(5);
        }
      });
    },
    signal(name: NodeJS.Signals) {
      deliver(name);
    },
    stop(signal: NodeJS.Signals = "SIGTERM", expected: ExitStatus = cleanExit(signal)) {
      stopped ??= waitFor(`server.stop: ${signal}`, async () => {
        clearTimeout(timer);
        running.delete(server);
        // Cleanup runs however the stop ended, and its own failure is reported with the stop's.
        let status: ExitStatus | undefined;
        const failures: unknown[] = [];
        try {
          status = await settle(signal, expected);
        } catch (error) {
          failures.push(error);
        }
        try {
          cleanup();
        } catch (error) {
          failures.push(error);
        }
        rmSync(scratch, { recursive: true, force: true });
        if (!status || failures.length)
          throw failures.length === 1
            ? failures[0]
            : new AggregateError(failures, "server stop failed");
        if (server.ready) await portsReleased(server.ready);
        return status;
      }, output);
      return stopped;
    },
  };
  /** Waits for the server's output to end after its exit; on timeout, releases the pipes. */
  async function drain(): Promise<void> {
    if (await within(drained, DRAIN_MS)) return;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    throw new Error(
      `server output not drained within ${DRAIN_MS} ms of its exit: a process it started holds its pipes`,
    );
  }
  /** Kills the process, then waits for its exit and output under their caps. */
  async function kill(): Promise<boolean> {
    child.kill("SIGKILL");
    const killed = await within(exited, KILL_MS);
    await drain().catch(() => {});
    return Boolean(killed);
  }
  /**
   * Delivers `signal` and waits for the exit under the stop cap and the output under its own. A
   * failed delivery or a hang kills the process. Returns the exit status when it is `expected`.
   */
  async function settle(signal: NodeJS.Signals, expected: ExitStatus): Promise<ExitStatus> {
    try {
      if (child.exitCode === null && child.signalCode === null) deliver(signal);
    } catch (error) {
      await kill();
      throw error;
    }
    const status = await within(exited, STOP_MS);
    if (!status) {
      const killed = await kill();
      throw new Error(
        `server did not exit within ${STOP_MS} ms of ${signal}${killed ? "" : `, nor within ${KILL_MS} ms of SIGKILL`}`,
      );
    }
    await drain();
    if (status.code !== expected.code || status.signal !== expected.signal)
      throw new Error(
        `server stopped with ${signal} ended ${status.signal ? `by ${status.signal}` : `with exit ${status.code}`}`,
      );
    return status;
  }
  /** The tail of the process's stderr, for a hang report while it starts or stops. */
  function output(): string {
    const tail = err.trim().slice(-STDERR_TAIL);
    return tail ? `stderr: ${JSON.stringify(tail)}` : "no stderr";
  }
  running.add(server);
  const started = readyLine.promise.then(
    (ready) => {
      clearTimeout(timer);
      server.ready = ready;
      server.endpoint = `http://${ready.listen.host}:${ready.listen.port}/`;
      return server;
    },
    async (error: unknown) => {
      clearTimeout(timer);
      await server.stop("SIGKILL").catch(() => {});
      throw error;
    },
  );
  return waitFor("launch", () => started, output);
}

/** Proves the server's TCP and UDP ports are free again by binding them. */
export async function portsReleased(ready: ReadyLine): Promise<void> {
  await bindTcp(ready.listen.host, ready.listen.port);
  await bindTcp(ready.diagnostics.host, ready.diagnostics.port);
  if (ready.webtransport) await bindUdp(ready.webtransport.host, ready.webtransport.port);
}

async function bindTcp(host: string, port: number): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", (error) =>
      reject(new Error(`TCP ${host}:${port} not released: ${error.message}`)),
    );
    probe.listen(port, host, () => resolve());
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

async function bindUdp(host: string, port: number): Promise<void> {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", (error) =>
        reject(new Error(`UDP ${host}:${port} not released: ${error.message}`)),
      );
      socket.bind(port, host, () => resolve());
    });
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

/** `promise`'s value, or undefined if it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}
