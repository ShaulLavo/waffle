import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import {
  launchWith,
  type ExitStatus,
  type Launcher,
  type ServerSpec,
} from "../../waffle-relay/conformance/launcher.ts";
import { binaryLauncher } from "../../waffle-relay/conformance/launchers/native.ts";
import { relayServerBinary } from "../../waffle-relay/scripts/build-server.ts";
import { createNodeFetch } from "../../waffle-relay/src/node-fetch.ts";
import { createRelayConnect } from "../../waffle-relay/src/tcp-client.ts";
import { mintRelayToken } from "../../waffle-relay/src/token.ts";
import { answer, questionOf, RrType, type Zone } from "./dns-lab.js";
import { DNS } from "./dns-cases.js";
import { runOk, withLibcRuntime } from "./libc-egress-runtime.js";
import { RELAY_BUILD_MS } from "./subprocess-caps.ts";

// The whole resolution path with the relay in it: musl's resolver in a real C program asks the
// kernel forwarder at 127.0.0.1:53, the forwarder hands the query to the process's `resolve`
// egress, that egress is the relay client's `resolve`, and the native relay server answers
// `POST /v1/dns` from a lab upstream on this host. tooling/test-wasi-libc.ts builds the fixture.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const FIXTURE = "libc-dns.wasm";
const HOST = "127.0.0.1";
const ORIGIN = "http://127.0.0.1:43913";
const PORT = 443;
const TOKEN_SECONDS = 600;
const RUN_MS = 120_000;
/**
 * Covers the launcher's worst stop: SIGTERM wait, SIGKILL wait and output drain (35 s together),
 * then its port check, so a slow or failed relay stop still finishes every later step.
 */
const TEARDOWN_MS = 60_000;
/** The exit a fault-injected relay stop reports in place of the clean one. */
const FAILED_STOP: ExitStatus = { code: 3, signal: null };
/** Names the relay's `dns.public` classifier treats as public, served only by the lab. */
const GRANTED = "granted.relay-lab.net";
const EXCLUDED = "excluded.relay-lab.net";
const REBIND = "rebind.relay-lab.net";
const zone: Zone = {
  [GRANTED]: { A: ["8.8.4.4"] },
  [EXCLUDED]: { A: ["8.8.8.8"] },
  [REBIND]: { A: ["10.0.0.7"] },
};
/** A TCP-only token: its DNS scope is the hostnames of its `dst` claim. */
const tokenScope = [
  { host: GRANTED, port: PORT },
  { host: REBIND, port: PORT },
];

interface Upstream {
  readonly port: number;
  /** Every question received, as `name/type`. */
  readonly questions: string[];
  close(): Promise<void>;
}

/** The lab zone as a UDP DNS server on this host's loopback. */
async function upstream(): Promise<Upstream> {
  const socket = createSocket("udp4");
  const questions: string[] = [];
  socket.on("message", (message, from) => {
    const request = new Uint8Array(message);
    const { name, type } = questionOf(request);
    questions.push(`${name}/${type}`);
    const reply = answer(zone, request);
    if (reply) socket.send(reply.message, from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, HOST, resolve));
  return {
    port: socket.address().port,
    questions,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** Reverse-order teardown: every step runs, and failures are thrown together after the last. */
class Teardown {
  readonly #steps: (() => Promise<unknown>)[] = [];

  add(step: () => Promise<unknown>): void {
    this.#steps.push(step);
  }

  async run(): Promise<void> {
    const failures: unknown[] = [];
    for (const step of this.#steps.splice(0).reverse()) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "teardown failed");
  }
}

const teardown = new Teardown();

afterEach(() => teardown.run(), TEARDOWN_MS);

type RelaySpec = Pick<ServerSpec, "destinations" | "publicDns">;

/** The lab upstream, a relay server that asks it and a client for that relay, in `owner`. */
async function startRelay(owner: Teardown, spec: RelaySpec, launcher: Launcher) {
  const lab = await upstream();
  owner.add(() => lab.close());
  const server = await launchWith(
    { ...spec, origins: [ORIGIN], nameservers: [{ host: HOST, port: lab.port }] },
    launcher,
  );
  owner.add(() => server.stop());
  const token = await mintRelayToken(server.secret, {
    exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS,
    sub: "dns-relay-libc",
    dst: tokenScope,
  });
  const relay = createRelayConnect({
    endpoint: server.endpoint,
    getToken: () => token,
    fetch: createNodeFetch(ORIGIN),
  });
  owner.add(() => relay.close());
  return { lab, relay };
}

/** Resolves each name with getaddrinfo(AF_INET) in the C fixture through a relay built from `spec`. */
async function resolveThroughRelay(
  spec: RelaySpec,
  names: readonly string[],
): Promise<{ outputs: string[]; questions: readonly string[] }> {
  const { lab, relay } = await startRelay(teardown, spec, binaryLauncher(relayServerBinary()));
  const outputs: string[] = [];
  const launcher = { path: DNS, fixture: FIXTURE, egress: { resolve: relay.resolve } };
  await withLibcRuntime(fixtures!, [launcher], async (runtime) => {
    for (const name of names) outputs.push(await runOk(runtime, DNS, ["name", name]));
  });
  return { outputs, questions: lab.questions };
}

/** `inner`, with every stop reported as failed after the server really stopped. */
function failingStop(inner: Launcher, scratches: string[]): Launcher {
  return {
    kind: inner.kind,
    plan(config, scratch) {
      scratches.push(scratch);
      return { ...inner.plan(config, scratch), status: () => FAILED_STOP };
    },
  };
}

/** Whether a UDP socket can bind `port` on the loopback, which it can once the lab closed. */
function udpPortFree(port: number): Promise<boolean> {
  const socket = createSocket("udp4");
  return new Promise<boolean>((resolve) => {
    socket.once("error", () => resolve(false));
    socket.bind(port, HOST, () => socket.close(() => resolve(true)));
  });
}

const expected = [`${GRANTED}: 8.8.4.4\n`, `${EXCLUDED}: EAI_NONAME\n`, `${REBIND}: EAI_NONAME\n`];
/** The excluded name never reaches the upstream; the rebinding name does, and is refused after. */
const asked = [`${GRANTED}/${RrType.A}`, `${REBIND}/${RrType.A}`];

describe.skipIf(!fixtures)("name resolution through the relay (bun run test:libc)", () => {
  // The relay server binary is built once per file, outside each test's hang cap.
  beforeAll(() => void relayServerBinary(), RELAY_BUILD_MS);

  test(
    "strict scope: the granted name resolves; token-excluded and rebinding names are NXDOMAIN",
    async () => {
      const destinations = [GRANTED, EXCLUDED, REBIND].map((host) => ({ host, port: PORT }));
      const result = await resolveThroughRelay({ destinations }, [GRANTED, EXCLUDED, REBIND]);
      expect(result.outputs).toEqual(expected);
      expect(result.questions).toEqual(asked);
    },
    RUN_MS,
  );

  test(
    "dns.public: a public name the token excludes is still NXDOMAIN with no upstream query",
    async () => {
      const destinations = [GRANTED, REBIND].map((host) => ({ host, port: PORT }));
      const result = await resolveThroughRelay({ destinations, publicDns: true }, [
        GRANTED,
        EXCLUDED,
        REBIND,
      ]);
      expect(result.outputs).toEqual(expected);
      expect(result.questions).toEqual(asked);
    },
    RUN_MS,
  );

  test(
    "a relay stop that fails still frees the lab DNS port and the relay's scratch",
    async () => {
      const owner = new Teardown();
      const scratches: string[] = [];
      const launcher = failingStop(binaryLauncher(relayServerBinary()), scratches);
      try {
        const { lab } = await startRelay(owner, { destinations: [] }, launcher);
        const failure = await owner.run().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(String(failure)).toContain(`ended with exit ${FAILED_STOP.code}`);
        expect(scratches.map((path) => existsSync(path))).toEqual([false]);
        expect(await udpPortFree(lab.port)).toBe(true);
      } finally {
        await owner.run().catch(() => {});
      }
    },
    RUN_MS,
  );
});
