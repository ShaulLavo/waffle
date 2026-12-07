import { afterEach, beforeEach, expect, test } from "bun:test";
import { AGAIN } from "../browser/net/protocol.js";
import {
  body,
  encode,
  handle,
  head,
  loopbackFetchPairs,
  type Peer,
  response,
} from "./loopback-fetch-fixture.js";

const openPairs = loopbackFetchPairs(beforeEach, afterEach);

const PORT = 32216;
/** Status of the stand-in for the real network, so a fetch that left the guest is visible. */
const OUTSIDE = 299;

/** URL host and `connect` host for each case, with whether it names this machine. */
const HOSTS = [
  { url: "127.0.0.1", connect: "127.0.0.1", loopback: true },
  { url: "127.0.0.2", connect: "127.0.0.2", loopback: true },
  { url: "127.255.255.254", connect: "127.255.255.254", loopback: true },
  { url: "127.1", connect: "127.1", loopback: true },
  { url: "0x7f.0.0.1", connect: "0x7f.0.0.1", loopback: true },
  { url: "0177.0.0.1", connect: "0177.0.0.1", loopback: true },
  { url: "127.0.0.1.", connect: "127.0.0.1.", loopback: true },
  { url: "localhost", connect: "localhost", loopback: true },
  { url: "localhost.", connect: "localhost.", loopback: true },
  { url: "LOCALHOST", connect: "LOCALHOST", loopback: true },
  { url: "0.0.0.0", connect: "0.0.0.0", loopback: true },
  { url: "[::1]", connect: "::1", loopback: true },
  { url: "[::]", connect: "::", loopback: true },
  { url: "[::ffff:127.0.0.2]", connect: "::ffff:127.0.0.2", loopback: true },
  { url: "128.0.0.1", connect: "128.0.0.1", loopback: false },
  { url: "126.255.255.255", connect: "126.255.255.255", loopback: false },
  { url: "127.example", connect: "127.example", loopback: false },
  { url: "127.cafe", connect: "127.cafe", loopback: false },
  { url: "127.0.0.1.example", connect: "127.0.0.1.example", loopback: false },
  { url: "127.256.0.1", connect: "127.256.0.1", loopback: false },
  { url: "localhost.example", connect: "localhost.example", loopback: false },
  { url: "[::2]", connect: "::2", loopback: false },
] as const;

const outside = async () => new Response("outside", { status: OUTSIDE });

/** Whether a guest `fetch` of `host` reached the guest server, not the outside network or a refusal. */
async function fetchReaches(server: Peer, client: Peer, listener: number, host: string) {
  const id = await handle(client, { op: "fetch", url: `http://${host}:${PORT}/` });
  for (let i = 0; i < 5000; i++) {
    const accepted = await server.call({ op: "accept", handle: listener });
    if (typeof accepted === "number" && accepted > 0) {
      await server.call({ op: "reply", handle: accepted, bytes: response(200, "") });
      expect(await head(client, id)).toMatchObject({ status: 200 });
      await client.call({ op: "close", handle: id });
      return true;
    }
    const state = await client.call({ op: "head", handle: id });
    if (state !== AGAIN) {
      await client.call({ op: "close", handle: id });
      return false;
    }
    await Bun.sleep(1);
  }
  throw Error(`fetch ${host} never settled`);
}

/** Whether a guest `connect` to `host` reached the guest server. */
async function connectReaches(server: Peer, client: Peer, listener: number, host: string) {
  const conn = await client.call({ op: "connect", host, port: PORT });
  if (typeof conn !== "number") throw Error("Expected connect status");
  if (conn < 0) return false;
  const accepted = await handle(server, { op: "accept", handle: listener });
  await server.call({ op: "close", handle: accepted });
  await client.call({ op: "close", handle: conn });
  return true;
}

test.each(["::", "localhost"])(
  "fetch and connect agree on which hosts reach a server bound to %s",
  async (bind) => {
    const pair = openPairs();
    const { server, client, listener } = await pair(outside, bind);
    const reached = [];
    for (const host of HOSTS) {
      reached.push({
        host: host.url,
        fetch: await fetchReaches(server, client, listener, host.url),
        connect: await connectReaches(server, client, listener, host.connect),
      });
    }
    for (const row of reached) expect(row.fetch, row.host).toBe(row.connect);
    if (bind !== "::") return;
    // A dual-stack bind accepts every loopback family, so the rule alone decides the outcome.
    expect(reached.map((row) => row.connect)).toEqual(HOSTS.map((host) => host.loopback));
  },
);

test("fetch reaches a guest server at 127.0.0.2", async () => {
  const pair = openPairs();
  const { server, client, listener } = await pair(outside);
  const served = server.call({ op: "respond", listener, bytes: response(200, "", "inside") });
  const id = await handle(client, { op: "fetch", url: `http://127.0.0.2:${PORT}/` });
  expect(await head(client, id)).toMatchObject({ status: 200 });
  expect(await body(client, id)).toEqual(encode("inside"));
  await served;
});
