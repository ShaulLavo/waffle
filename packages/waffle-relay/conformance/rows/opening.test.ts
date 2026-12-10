// Group 2: the opening state as wire rows (the server-side opening and timeout unit tests they
// replace are listed in retired.json). WebTransport byte-split rows are in browser/.
import { expect } from "bun:test";
import { launch } from "../launcher.ts";
import { expectClean, row, within } from "../support/rows.ts";
import { echo, refusedPort, silent, sink, stalledAccept, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, openWithEarlyInput } from "../support/websocket.ts";

const HOST = "relay.conformance.test";

row(
  "g2.ws.fragmented-header",
  "header split across WebSocket continuation frames opens normally",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    const result = await open(server, { host: HOST, port: 9000 }, { fragmented: true });
    if (!result.ok) throw new Error(JSON.stringify(result));
    context.carrier(result.stream.carrier);
    const chunks: Uint8Array[] = [];
    result.stream.setReader((bytes) => chunks.push(bytes.slice()));
    await result.stream.write(new TextEncoder().encode("fragmented"));
    result.stream.fin();
    expect((await result.stream.close()).code).toBe(1000);
    expect(Buffer.concat(chunks).toString()).toBe("fragmented");
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g2.ws.early-input",
  "DATA while the dial is pending: protocol close, no reply, admission released, one log",
  async (context) => {
    const stalled = await stalledAccept();
    const server = await launch({
      destinations: [
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
    });
    try {
      let socket: import("ws").WebSocket | undefined;
      const pending = open(
        server,
        { host: HOST, port: 9000 },
        {
          beforeHeader(ws) {
            socket = ws;
          },
        },
      );
      await server.until((value) => value.activeStreams === 1, 5000, "stream admitted");
      // The header is in; the dial cannot complete. Send payload before any reply.
      await Bun.sleep(100);
      socket!.send(Uint8Array.of(0, 1, 2, 3));
      const result = await pending;
      context.carrier("websocket");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect({ code: result.code, close: result.close }).toEqual({
        code: "carrier-closed",
        close: 1008,
      });
      await expectClean(server);
      await server.untilLog((logs) => logs.length > 0);
      await Bun.sleep(100);
      expect(server.logs.filter((entry) => entry.event === "open")).toEqual([]);
      await server.stop();
    } finally {
      await stalled.close();
    }
  },
);

row(
  "g2.ws.early-input-fast-target",
  "DATA in the header's socket write, on a target that accepts at once: protocol close, never dialled",
  async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    // The payload shares the header's socket write, so the relay reads it before it can reply,
    // whichever of the dial and the carrier it polls first.
    const opens = 8;
    const closes: unknown[] = [];
    for (let attempt = 0; attempt < opens; attempt++) {
      const result = await openWithEarlyInput(
        server,
        { host: HOST, port: 9000 },
        Uint8Array.of(0, 1, 2, 3),
      );
      closes.push("reply" in result ? result.reply : result);
    }
    context.evidence("closes", closes);
    expect(closes).toEqual(Array.from({ length: opens }, () => ({ close: 1008 })));
    // The early input is ready before the dial would start, so the target is never dialled.
    await expectClean(server, [destination]);
    expect(destination.accepted).toEqual([]);
    await server.untilLog((logs) => logs.length === opens);
    expect(server.logs.filter((entry) => entry.event === "open")).toEqual([]);
    await server.stop();
  },
);

row(
  "g2.ws.cancelled-open",
  "client leaves during a pending dial: admission released before the connect deadline",
  async (context) => {
    const stalled = await stalledAccept();
    const server = await launch({
      destinations: [
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
      limits: { connectTimeoutMs: 20_000 },
    });
    try {
      let socket: import("ws").WebSocket | undefined;
      const pending = open(
        server,
        { host: HOST, port: 9000 },
        {
          beforeHeader(ws) {
            socket = ws;
          },
        },
      );
      await server.until((value) => value.activeStreams === 1, 5000, "stream admitted");
      await Bun.sleep(200);
      const cancelled = performance.now();
      socket!.terminate();
      const result = await pending;
      context.carrier("websocket");
      expect(result.ok).toBe(false);
      await expectClean(server, [], 3000);
      context.evidence("releasedMs", Math.round(performance.now() - cancelled));
      await server.untilLog((logs) => logs.some((entry) => entry.event === "close"), 3000);
      expect(server.logs.filter((entry) => entry.event === "open")).toEqual([]);
      expect(server.logs.filter((entry) => entry.event === "close")).toHaveLength(1);
      await server.stop();
    } finally {
      await stalled.close();
    }
  },
);

row(
  "g2.ws.connect-timeout",
  "a dial that never completes: target-timeout reply, admission released, one log",
  async (context) => {
    const stalled = await stalledAccept();
    const server = await launch({
      destinations: [
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
      limits: { connectTimeoutMs: 300 },
    });
    try {
      const result = await open(server, { host: HOST, port: 9000 });
      context.carrier("websocket");
      expect(result.ok ? "open" : result.code).toBe("target-timeout");
      await expectClean(server);
      await server.untilLog((logs) => logs.some((entry) => entry.event !== "open"), 3000);
      await Bun.sleep(300);
      expect(server.logs.filter((entry) => entry.event === "open")).toEqual([]);
      expect(server.logs).toHaveLength(1);
      await server.stop();
    } finally {
      await stalled.close();
    }
  },
);

for (const [label, code] of [
  ["relay-auth", "relay-auth"],
  ["destination-denied", "destination-denied"],
  ["target-refused", "target-refused"],
] as const)
  row(
    `g2.ws.denial-before-close-${label}`,
    `${code}: the reply arrives whole, then the server closes the carrier with 4001`,
    async (context) => {
      const refused = await refusedPort();
      const server = await launch({
        destinations: [{ host: HOST, port: 9000, connect: { host: "127.0.0.1", port: refused } }],
      });
      const destination =
        label === "destination-denied"
          ? { host: "other.conformance.test", port: 9000 }
          : { host: HOST, port: 9000 };
      const token = label === "relay-auth" ? mint("x".repeat(64)) : undefined;
      const result = await open(server, destination, token ? { token } : {});
      context.carrier("websocket");
      expect(result.ok ? "open" : result.code).toBe(code);
      if (result.ok) throw new Error("the open was accepted");
      expect(result.reply).toEqual({ v: 1, ok: false, code });
      // The server closes the carrier itself, with the target-reset code (4001, the WebSocket twin
      // of the WebTransport denial's code 1); the client closes nothing.
      const closed = await within(result.closed, 5000, "the server's carrier close");
      context.evidence("close", closed.code);
      expect(closed.code).toBe(4001);
      await expectClean(server);
      await server.stop();
    },
  );

row(
  "g2.ws.header-timeout",
  "no header within headerTimeoutMs: 1008 and admission released",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { headerTimeoutMs: 200 },
    });
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(server.endpoint.replace(/^http/, "ws") + "v1/tcp", {
      origin: server.origin,
    });
    ws.on("error", () => {});
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    context.carrier("websocket");
    expect(await within(closed, 5000, "header timeout")).toBe(1008);
    await expectClean(server);
    expect(destination.accepted).toHaveLength(0);
    await server.stop();
  },
);

for (const [label, first, expected] of [
  ["invalid-json", "{not json", { code: "protocol" }],
  ["version-2", "v2", { code: "protocol" }],
  ["window-too-small", "w100", { code: "protocol" }],
  ["port-0", "p0", { code: "destination-denied" }],
  ["host-credentials", "cred", { code: "destination-denied" }],
  ["binary-first", "binary", { close: 1008 }],
  ["oversized-header", "big", { close: 1008 }],
  // Pinned-admission candidates (`names`): only a numeric host carries them, one or two, each
  // spelled canonically.
  ["names-not-a-list", "names-string", { code: "protocol" }],
  ["names-excess", "names-three", { code: "protocol" }],
  ["names-on-a-named-host", "names-named", { code: "protocol" }],
  ["names-numeric-candidate", "names-numeric", { code: "protocol" }],
  ["names-empty", "names-empty", { code: "protocol" }],
  ["names-empty-on-a-named-host", "names-empty-named", { code: "protocol" }],
  ["names-noncanonical-candidate", "names-noncanonical", { code: "protocol" }],
] as const)
  row(
    `g2.ws.malformed-${label}`,
    `malformed open (${label}): refused before any target socket`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({ destinations: [destination.destination(HOST)] });
      const token = mint(server.secret);
      const header = (extra: Record<string, unknown>) =>
        JSON.stringify({ v: 1, token, host: HOST, port: 9000, window: 262144, ...extra });
      const raw: string | Uint8Array = {
        "{not json": "{not json",
        v2: header({ v: 2 }),
        w100: header({ window: 100 }),
        p0: header({ port: 0 }),
        cred: header({ host: `user@${HOST}` }),
        binary: Uint8Array.of(0, 1, 2, 3),
        big: header({ token: "x".repeat(9000) }),
        "names-string": header({ host: "127.0.0.1", names: HOST }),
        "names-three": header({ host: "127.0.0.1", names: ["a.test", "b.test", HOST] }),
        "names-named": header({ names: [HOST] }),
        "names-numeric": header({ host: "127.0.0.1", names: ["127.0.0.2"] }),
        "names-empty": header({ host: "127.0.0.1", names: [] }),
        "names-empty-named": header({ names: [] }),
        // Only the exact canonical spelling: a client canonicalizes before it sends.
        "names-noncanonical": header({ host: "127.0.0.1", names: [HOST.toUpperCase() + "."] }),
      }[first];
      const result = await open(server, { host: HOST, port: 9000 }, { rawFirst: raw });
      context.carrier("websocket");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      if ("code" in expected) expect(result.code).toBe(expected.code);
      else
        expect({ code: result.code, close: result.close }).toEqual({
          code: "carrier-closed",
          close: expected.close,
        });
      await expectClean(server);
      expect(destination.accepted).toHaveLength(0);
      await server.stop();
    },
  );

row(
  "g2.ws.max-open-bytes",
  "a header above maxOpenBytes is refused before admission",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { maxOpenBytes: 64 },
    });
    const result = await open(server, { host: HOST, port: 9000 });
    context.carrier("websocket");
    expect(result.ok).toBe(false);
    if (!result.ok) context.evidence("refusal", { code: result.code, close: result.close });
    await expectClean(server);
    expect(destination.accepted).toHaveLength(0);
    await server.stop();
  },
);
