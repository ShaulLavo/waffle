import { expect, test } from "bun:test";
import { createNativeRelay } from "../src/node-webtransport-internal.js";
import { trackUdpSockets } from "./fixtures/udp-sockets.js";

const dependencies = {
  wallNow: Date.now,
  monotonicNow: () => performance.now(),
  scheduleCheck() {
    return () => {};
  },
  endpointStateChanged() {},
};

test("invalid operator material fails before the HTTP relay is constructed", () => {
  expect(() =>
    createNativeRelay(
      {
        credential: "http-credential-123",
        allowedOrigins: ["https://relay.example"],
        tcp: {
          tokenSecret: crypto.getRandomValues(new Uint8Array(32)),
          destinations: [],
          webtransport: {
            bind: { host: "0.0.0.0", port: 4433 },
            advertisedUrl: "https://relay.example:4433/v1/tcp/wt",
            certificate: { cert: "not a certificate", key: "not a key" },
          },
        },
      },
      dependencies,
    ),
  ).toThrow("certificate");
});

test("a loopback bind on port 0 advertises the port the endpoint bound", async () => {
  const native = createNativeRelay(
    {
      credential: "http-credential-123",
      allowedOrigins: ["https://relay.example"],
      tcp: {
        tokenSecret: crypto.getRandomValues(new Uint8Array(32)),
        destinations: [],
        webtransport: { bind: { host: "127.0.0.1", port: 0 } },
      },
    },
    dependencies,
  );
  try {
    await native.relay.tcp!.ready;
    const url = new URL(native.lifecycle().discovery()!.url);
    expect([url.hostname, url.pathname]).toEqual(["127.0.0.1", "/v1/tcp/wt"]);
    expect(Number(url.port)).toBeGreaterThan(0);
  } finally {
    await native.relay.close();
  }
  expect(native.lifecycle().status().ownedEndpoints).toBe(0);
  expect(native.lifecycle().discovery()).toBeNull();
});

test("a rotation on port 0 closes the replaced endpoint's socket", async () => {
  const sockets = trackUdpSockets();
  let ahead = 0;
  let check = () => {};
  const replaced = Promise.withResolvers<void>();
  const native = createNativeRelay(
    {
      credential: "http-credential-123",
      allowedOrigins: ["https://relay.example"],
      tcp: {
        tokenSecret: crypto.getRandomValues(new Uint8Array(32)),
        destinations: [],
        webtransport: { bind: { host: "127.0.0.1", port: 0 }, rotationMs: 60_000 },
      },
    },
    {
      ...dependencies,
      wallNow: () => Date.now() + ahead,
      scheduleCheck(callback) {
        check = callback;
        return () => {};
      },
      endpointStateChanged(state, generation) {
        if (state === "serving" && generation === 2) replaced.resolve();
      },
    },
  );
  try {
    await native.relay.tcp!.ready;
    const [first] = sockets.open;
    ahead = 61_000;
    check();
    await replaced.promise;
    expect([sockets.open.size, sockets.open.has(first!)]).toEqual([1, false]);
  } finally {
    sockets.restore();
    await native.relay.close();
  }
  expect(sockets.open.size).toBe(0);
});
