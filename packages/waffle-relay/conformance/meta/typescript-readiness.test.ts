// The TypeScript server wrapper reports ready only with an advertised WebTransport endpoint.
// Discovery answers null while a certificate rotation replaces the endpoint, and a rotation can be
// due as soon as the first request arrives.
import { expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { launch } from "../launcher.ts";
import { advertisedEndpoint } from "../launchers/advertised.ts";
import { serverRole } from "../support/role.ts";

const { server: kind, runtime } = serverRole();
const hold = join(import.meta.dir, "../fixtures/hold-first-discovery.ts");

async function withNodeOptions<T>(options: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = options;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}

// The preload travels in NODE_OPTIONS, and the native server has no wrapper.
test.skipIf(kind !== "typescript" || runtime !== "node")(
  "a rotation under way at startup delays readiness until an endpoint is advertised",
  async () => {
    const server = await withNodeOptions(`--import=${hold}`, () =>
      launch({ destinations: [], webtransport: { rotationMs: 2000 } }),
    );
    try {
      expect(server.ready.webtransport!.port).toBeGreaterThan(0);
      const beforeReady = server.stdout().split('"event":"ready"')[0]!;
      expect(beforeReady).toContain('"result":"serving","generation":2');
    } finally {
      await server.stop();
    }
  },
  60_000,
);

test("readiness fails clearly when no endpoint is advertised within the deadline", async () => {
  const relay = new EventEmitter();
  await expect(
    advertisedEndpoint(
      async () => undefined,
      (signal) => once(relay, "serving", { signal }),
      50,
    ),
  ).rejects.toThrow("no WebTransport endpoint advertised within 50 ms");
});

test("readiness asks again when the relay reports an endpoint serving", async () => {
  const relay = new EventEmitter();
  let asked = 0;
  const url = await advertisedEndpoint(
    async () => {
      if (++asked > 1) return "https://127.0.0.1:4433/";
      queueMicrotask(() => relay.emit("serving"));
      return undefined;
    },
    (signal) => once(relay, "serving", { signal }),
    60_000,
  );
  expect({ url, asked }).toEqual({ url: "https://127.0.0.1:4433/", asked: 2 });
});
