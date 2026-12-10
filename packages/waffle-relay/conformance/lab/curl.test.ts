// Lab row: real curl, unmodified, as a Waffle program whose egress is the relay client. curl's
// resolver asks the kernel DNS forwarder, which asks the relay's `resolve`; the relay's resolver
// asks the lab resolver. curl then connects to the numeric answer, the kernel attaches the name it
// learned, and the relay admits the pin by that name. The operator grants only the name: no
// numeric entry and no override.
import { dirname, basename } from "node:path";
import { expect } from "bun:test";
import type { NetOutboundTarget } from "../../../waffle/browser/net/outbound.js";
import { runOk, withLibcRuntime } from "../../../waffle/tests/libc-egress-runtime.js";
import { createNodeFetch } from "../../src/node-fetch.ts";
import { createNodeWebSocket } from "../../src/node-websocket.ts";
import { createRelayConnect } from "../../src/tcp-client.ts";
import { launch } from "../launcher.ts";
import { expectClean, onTeardown, row } from "../support/rows.ts";
import { mint } from "../support/token.ts";

interface Lab {
  readonly canary: string;
}
/** Read when the row runs, so listing row IDs works outside the lab. */
const lab: Lab = new Proxy({} as Lab, {
  get(_, key: keyof Lab) {
    const text = process.env.CONFORMANCE_LAB;
    if (!text) throw new Error("lab rows run through conformance/lab/run.ts");
    return (JSON.parse(text) as Lab)[key];
  },
});

const CANARY = "canary.qual.test";
/** The canary's HTTP port (lab/canary.ts). */
const HTTP_PORT = 8000;
const CURL = "/usr/bin/curl";
/** curl's own cap; the row's hang cap is above it. */
const CURL_MAX_SECONDS = 30;
const ROW_MS = 90_000;

interface Accept {
  readonly port: number;
  readonly local: { address: string; port: number };
}
const accepted = async (): Promise<Accept[]> =>
  (await fetch(`http://${lab.canary}:8080/accepted`)).json() as Promise<Accept[]>;

row(
  "g3.pin.curl-by-name",
  "curl reaches the canary's HTTP port by name, with only the name granted",
  async (context) => {
    const fixture = process.env.CONFORMANCE_LAB_CURL;
    if (!fixture) throw new Error("CONFORMANCE_LAB_CURL names curl.wasm (lab/run.ts mounts it)");
    const server = await launch({ destinations: [{ host: CANARY, port: HTTP_PORT }] });
    context.carrier("websocket");
    const relay = createRelayConnect({
      endpoint: server.endpoint,
      getToken: () => mint(server.secret, { sub: "curl" }),
      carriers: ["websocket"],
      webSocket: createNodeWebSocket(server.origin),
      fetch: createNodeFetch(server.origin),
    });
    onTeardown(() => relay.close());
    const targets: NetOutboundTarget[] = [];
    const egress = {
      resolve: relay.resolve,
      connect: (target: NetOutboundTarget, signal: AbortSignal) => {
        targets.push(target);
        return relay.connect(target, signal);
      },
    };
    context.evidence("targets", targets);
    const before = (await accepted()).length;
    let body = "";
    await withLibcRuntime(
      dirname(fixture),
      [{ path: CURL, fixture: basename(fixture), egress }],
      async (runtime) => {
        body = await runOk(runtime, CURL, [
          "-sS",
          "--max-time",
          String(CURL_MAX_SECONDS),
          `http://${CANARY}:${HTTP_PORT}/`,
        ]);
      },
    );
    expect(body).toBe("canary\n");
    expect(targets).toEqual([{ host: lab.canary, port: HTTP_PORT, names: [CANARY] }]);
    const now = await accepted();
    expect(now.length).toBe(before + 1);
    expect(now.at(-1)).toMatchObject({ port: HTTP_PORT, local: { address: lab.canary, port: HTTP_PORT } });
    await relay.close();
    await expectClean(server);
    await server.stop();
  },
  ROW_MS,
);
