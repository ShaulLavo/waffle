import { expect, test } from "bun:test";
import { createRelayConnect } from "../src/tcp-client.js";
import { createNodeFetch } from "../src/node-fetch.js";
import type { RelayFetch } from "../src/tcp-protocol.js";

const query = new Uint8Array(29).fill(1);
const answer = new Uint8Array(45).fill(2);

function dnsResponse(body: BodyInit | null, status = 200, type = "application/dns-message") {
  return new Response(body, { status, headers: { "content-type": type } });
}

function relay(fetch: RelayFetch, connectTimeoutMs = 1000) {
  return createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => "secret-token",
    fetch,
    connectTimeoutMs,
  });
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "resolved";
}

test("resolve posts one DNS message with the token in a header only", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const client = relay(async (url, init) => {
    seen.push({ url, init });
    return dnsResponse(answer.slice());
  });
  const caller = query.slice();
  const reply = await client.resolve(caller, new AbortController().signal);
  expect(reply).toEqual(answer);
  const [{ url, init }] = seen as [{ url: string; init: RequestInit }];
  expect(url).toBe("https://relay.example/v1/dns");
  expect(url).not.toContain("secret-token");
  expect(init).toMatchObject({
    method: "POST",
    headers: { authorization: "Bearer secret-token", "content-type": "application/dns-message" },
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  });
  // The body is a copy of the caller's bytes.
  expect(init.body).toEqual(query);
  expect(init.body).not.toBe(caller);
  await client.close();
});

test("resolve calls fetch unbound, as a page's own fetch requires", async () => {
  const receivers: unknown[] = [];
  // A browser's fetch throws "Illegal invocation" when called with any receiver but the window.
  const client = relay(function (this: unknown) {
    receivers.push(this);
    return Promise.resolve(dnsResponse(answer.slice()));
  });
  expect(await client.resolve(query.slice(), new AbortController().signal)).toEqual(answer);
  expect(receivers).toEqual([undefined]);
  await client.close();
});

test("refusals and bad replies map to connect error codes", async () => {
  const cases: [Response, string][] = [
    [dnsResponse(null, 401, "application/json"), "EACCES"],
    [dnsResponse(null, 403, "application/json"), "EACCES"],
    [dnsResponse(null, 429, "application/json"), "ECONNREFUSED"],
    [dnsResponse(null, 503, "application/json"), "ENETUNREACH"],
    [dnsResponse(null, 400, "application/json"), "ECONNRESET"],
    [dnsResponse(answer.slice(), 200, "application/json"), "ECONNRESET"],
    [dnsResponse(new Uint8Array(65536)), "ECONNRESET"],
    [dnsResponse(new Uint8Array(11)), "ECONNRESET"],
  ];
  for (const [response, code] of cases) {
    const client = relay(async () => response);
    expect(await failure(client.resolve(query, new AbortController().signal))).toBe(code);
    await client.close();
  }
  const offline = relay(async () => {
    throw new TypeError("network");
  });
  expect(await failure(offline.resolve(query, new AbortController().signal))).toBe("ENETUNREACH");
  await offline.close();
});

test("queries outside the relay's size bounds are never sent", async () => {
  let sent = 0;
  const client = relay(async () => {
    sent++;
    return dnsResponse(answer.slice());
  });
  for (const size of [0, 11, 4097]) {
    const bytes = new Uint8Array(size);
    expect(await failure(client.resolve(bytes, new AbortController().signal))).toBe("ECONNRESET");
  }
  expect(await client.resolve(new Uint8Array(4096), new AbortController().signal)).toEqual(answer);
  expect(sent).toBe(1);
  await client.close();
});

test("abort, the deadline and revocation end a pending exchange", async () => {
  const hang: RelayFetch = (_, init) =>
    new Promise((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  const aborted = relay(hang);
  const controller = new AbortController();
  const pending = aborted.resolve(query, controller.signal);
  const reason = new Error("caller");
  controller.abort(reason);
  expect(await pending.catch((error: unknown) => error)).toBe(reason);
  await aborted.close();

  const slow = relay(hang, 20);
  expect(await failure(slow.resolve(query, new AbortController().signal))).toBe("ETIMEDOUT");
  await slow.close();

  const revoked = relay(hang);
  const inflight = revoked.resolve(query, new AbortController().signal);
  revoked.revoke();
  expect(await failure(inflight)).toBe("ECONNRESET");
  expect(await failure(revoked.resolve(query, new AbortController().signal))).toBe("EACCES");
  await revoked.close();
});

test("a caller abort after the reply's end of stream settles still rejects", async () => {
  const controller = new AbortController();
  const reason = new Error("caller");
  const reads = [
    { done: false, value: answer.slice() },
    { done: true, value: undefined },
  ];
  // The final read is already settled when the caller aborts, so it wins its race against the
  // abort: only a check after the exchange can refuse the reply.
  const reader = {
    read() {
      const read = Promise.resolve(reads.shift());
      if (reads.length === 0) queueMicrotask(() => controller.abort(reason));
      return read;
    },
    cancel: () => Promise.resolve(),
  };
  const response = {
    status: 200,
    headers: new Headers({ "content-type": "application/dns-message" }),
    body: { getReader: () => reader },
  } as unknown as Response;
  const client = relay(async () => response);
  expect(await client.resolve(query, controller.signal).catch((error: unknown) => error)).toBe(
    reason,
  );
  expect(controller.signal.aborted).toBe(true);
  await client.close();
});

test("createNodeFetch sends the page origin", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => new Response(request.headers.get("origin")),
  });
  try {
    const fetcher = createNodeFetch("http://app.example");
    const response = await fetcher(`http://127.0.0.1:${server.port}/`, {
      method: "POST",
      headers: { authorization: "Bearer t" },
    });
    expect(await response.text()).toBe("http://app.example");
  } finally {
    await server.stop(true);
  }
});
