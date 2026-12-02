// Qualification: Waffle NetHost -> NetHelper -> Wisp adapter -> pinned Epoxy -> fixtures.
// Needs the disposable lab (WISP_QUAL_LAB=<dir with conf/password>); skipped otherwise.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { NetNamespace } from "../browser/net/helper.js";
import { createWispConnector, type WispDiagnostic, type WispLimits } from "../browser/net/wisp.js";
import { networkPeer } from "./network-worker-peer.js";

const LAB = process.env.WISP_QUAL_LAB;
const B = process.env.WISP_QUAL_URL_B ?? "ws://127.0.0.1:47101/wisp/";
const A = process.env.WISP_QUAL_URL_A ?? "ws://127.0.0.1:47102/wisp/";
const password = LAB ? (await Bun.file(`${LAB}/conf/password`).text()).trim() : "";
const AGAIN = -2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Peer = ReturnType<typeof networkPeer>;

const pattern = (n: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
};

function fixtureLog(): string {
  const r = Bun.spawnSync(["docker", "logs", "wisp-qual-fixture"]);
  return r.stdout.toString() + r.stderr.toString();
}

async function waitFor<T>(op: () => Promise<T>, done: (v: T) => boolean, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await op();
    if (done(v)) return v;
    if (Date.now() > end) throw Error(`timed out; last ${String(v)}`);
    await Bun.sleep(2);
  }
}

async function withWisp(
  run: (client: Peer, diagnostics: WispDiagnostic[]) => Promise<void>,
  options: { url?: string; limits?: WispLimits; creds?: string } = {},
) {
  const diagnostics: WispDiagnostic[] = [];
  const wisp = createWispConnector({
    url: options.url ?? B,
    credentials: () => ({ username: "waffle", password: options.creds ?? password }),
    limits: options.limits,
    onDiagnostic: (event) => diagnostics.push(event),
  });
  const namespace = await NetNamespace.create();
  const client = networkPeer(namespace, {}, wisp.connect);
  try {
    await client.ready;
    await run(client, diagnostics);
    expect(client.failures).toEqual([]);
  } finally {
    client.close();
    wisp.dispose();
    namespace.dispose();
  }
}

async function connect(client: Peer, host: string, port: number): Promise<number> {
  const handle = await client.call({ op: "connect", host, port });
  if (typeof handle !== "number" || handle <= 0)
    throw Error(`connect ${host}:${port} -> ${handle}`);
  // Wait for Open (writes stop returning AGAIN) or an error.
  await waitFor(
    () => client.call({ op: "write", handle, bytes: new Uint8Array() }),
    (v) => v !== AGAIN,
  );
  return handle;
}

async function writeAll(client: Peer, handle: number, bytes: Uint8Array) {
  for (let at = 0; at < bytes.length;) {
    const n = (await client.call({ op: "write", handle, bytes: bytes.subarray(at) })) as number;
    if (n === AGAIN) {
      await Bun.sleep(1);
      continue;
    }
    if (n < 0) throw Error(`write ${n} ${await client.call({ op: "error", handle })}`);
    at += n;
  }
}

/** Reads until EOF, error, or `limit` bytes. Returns bytes plus the terminal status. */
async function readUntil(client: Peer, handle: number, limit = Infinity, pace = 0) {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    if (total >= limit) return { bytes: Buffer.concat(chunks), end: "limit" as const };
    const v = await client.call({ op: "read", handle, cap: 65536 });
    if (v instanceof Uint8Array) {
      chunks.push(v);
      total += v.length;
      if (pace) await Bun.sleep(pace);
      continue;
    }
    if (v === AGAIN) {
      await Bun.sleep(1);
      continue;
    }
    if (v === 0) return { bytes: Buffer.concat(chunks), end: "eof" as const };
    const error = JSON.parse((await client.call({ op: "error", handle })) as string);
    return { bytes: Buffer.concat(chunks), end: "error" as const, error };
  }
}

function connectMany(client: Peer, count: number, port: number): Promise<number[]> {
  const handles: Promise<number>[] = [];
  for (let i = 0; i < count; i++) handles.push(connect(client, "fixture.internal.test", port));
  return Promise.all(handles);
}

async function logIncludes(text: string, ms: number): Promise<void> {
  await waitFor(async () => fixtureLog().includes(text), Boolean, ms);
}

async function logGrows(marker: string, before: number): Promise<void> {
  const count = async () => fixtureLog().split(marker).length;
  await waitFor(count, (n) => n > before);
}

function kinds(list: readonly WispDiagnostic[]): Set<string> {
  return new Set(Array.from(list, (d) => d.type));
}

function seen(list: readonly WispDiagnostic[], type: string, generation: number): boolean {
  return list.some((d) => d.type === type && "generation" in d && d.generation >= generation);
}

/** One fresh echo stream; false while the gateway is still restarting. */
async function echoOnce(client: Peer): Promise<boolean> {
  const h = (await client.call({
    op: "connect",
    host: "fixture.internal.test",
    port: 7,
  })) as number;
  await Bun.sleep(300);
  const written = await client.call({ op: "write", handle: h, bytes: encoder.encode("g2") });
  const read = await readUntil(client, h, 2).catch(() => null);
  await client.call({ op: "close", handle: h });
  return written === 2 && read !== null && decoder.decode(read.bytes) === "g2";
}

async function echoIntact(client: Peer, h: number, size: number): Promise<void> {
  const body = pattern(size);
  const reading = readUntil(client, h, body.length);
  await writeAll(client, h, body);
  expect(Buffer.compare((await reading).bytes, Buffer.from(body))).toBe(0);
  await client.call({ op: "close", handle: h });
}

async function readError(client: Peer, handle: number) {
  const r = await readUntil(client, handle);
  return r.end === "error" ? r.error.code : r.end;
}

describe.skipIf(!LAB)("Wisp adapter against pinned Epoxy", () => {
  test("echo round trip; hostname peer is unavailable, not substituted", async () => {
    await withWisp(async (client) => {
      const h = await connect(client, "fixture.internal.test", 7);
      await writeAll(client, h, encoder.encode("hello wisp\n"));
      const r = await readUntil(client, h, 11);
      expect(decoder.decode(r.bytes)).toBe("hello wisp\n");
      expect(await client.call({ op: "peer", handle: h })).toBe(-4);
      expect(JSON.parse((await client.call({ op: "error", handle: 0 })) as string)).toMatchObject({
        code: "ENOTSUP",
        syscall: "getpeername",
      });
      expect(await client.call({ op: "addr", handle: h })).toBe(-4);
      await client.call({ op: "close", handle: h });
    });
  });

  test("numeric target reports its logical peer identity (profile A, public IP)", async () => {
    await withWisp(
      async (client) => {
        const h = await connect(client, "1.1.1.1", 80);
        expect(JSON.parse((await client.call({ op: "peer", handle: h })) as string)).toEqual({
          address: "1.1.1.1",
          family: "IPv4",
          port: 80,
        });
        expect(JSON.parse((await client.call({ op: "addr", handle: h })) as string)).toEqual({
          address: "0.0.0.0",
          family: "IPv4",
          port: 0,
        });
        await writeAll(
          client,
          h,
          encoder.encode("GET / HTTP/1.0\r\nHost: one.one.one.one\r\n\r\n"),
        );
        const r = await readUntil(client, h);
        expect(decoder.decode(r.bytes.subarray(0, 12))).toMatch(/^HTTP\/1\.[01] \d{3}/);
        expect(r.end).toBe("eof");
      },
      { url: A },
    );
  });

  test("SHUT_WR is rejected with ENOTSUP before any state change; writes still work", async () => {
    await withWisp(async (client) => {
      const h = await connect(client, "fixture.internal.test", 7);
      expect(await client.call({ op: "shutdown", handle: h })).toBe(-4);
      expect(JSON.parse((await client.call({ op: "error", handle: 0 })) as string)).toMatchObject({
        code: "ENOTSUP",
        syscall: "shutdown",
      });
      await writeAll(client, h, encoder.encode("still-writable"));
      expect(decoder.decode((await readUntil(client, h, 14)).bytes)).toBe("still-writable");
    });
  });

  test("HTTP download of 5 MB is byte-exact and ends with EOF", async () => {
    await withWisp(async (client) => {
      const h = await connect(client, "fixture.internal.test", 80);
      await writeAll(
        client,
        h,
        encoder.encode("GET /bytes/5000000 HTTP/1.0\r\nHost: fixture.internal.test\r\n\r\n"),
      );
      const r = await readUntil(client, h);
      expect(r.end).toBe("eof");
      const split = r.bytes.indexOf("\r\n\r\n") + 4;
      expect(Buffer.compare(r.bytes.subarray(split), Buffer.from(pattern(5_000_000)))).toBe(0);
    });
  });

  test("final close drains an 8 MiB upload before CLOSE", async () => {
    // A random head makes this run's digest unique, so an earlier run's log line cannot match.
    const body = pattern(8 << 20);
    crypto.getRandomValues(body.subarray(0, 32));
    const sha = createHash("sha256").update(body).digest("hex");
    await withWisp(async (client) => {
      const h = await connect(client, "fixture.internal.test", 9);
      await writeAll(client, h, body);
      await client.call({ op: "close", handle: h });
      await logIncludes(`sink close ${body.length} ${sha}`, 100_000);
    });
  }, 120_000);

  test("peer FIN closes the whole Wisp stream: EOF, then writes fail (documented deviation)", async () => {
    await withWisp(async (client) => {
      const before = fixtureLog().split("halfclose").length;
      const h = await connect(client, "fixture.internal.test", 10);
      const r = await readUntil(client, h);
      expect(decoder.decode(r.bytes)).toBe("bye\n");
      expect(r.end).toBe("eof");
      // Linux would deliver these bytes to the half-closed peer; Wisp cannot.
      const first = await client.call({ op: "write", handle: h, bytes: encoder.encode("late") });
      await Bun.sleep(300);
      const second = await client.call({ op: "write", handle: h, bytes: encoder.encode("late") });
      expect([first, second]).toContain(-1);
      await logGrows("halfclose", before);
      expect(fixtureLog()).toContain("halfclose received-after-fin 0");
    });
  });

  test("refusal, DNS failure, policy denial and reset map to distinct guest errors after optimistic open", async () => {
    await withWisp(async (client) => {
      const cases: [string, number, string][] = [
        ["fixture.internal.test", 81, "EHOSTUNREACH"],
        ["nonexistent.invalid", 80, "EHOSTUNREACH"],
        ["admin.internal.test", 80, "EACCES"],
        ["metadata.qual.test", 80, "EHOSTUNREACH"],
        ["example.com", 25, "EACCES"],
      ];
      for (const [host, port, code] of cases) {
        const h = await connect(client, host, port);
        expect([host, await readError(client, h)]).toEqual([host, code]);
        await client.call({ op: "close", handle: h });
      }
      const h = await connect(client, "fixture.internal.test", 12);
      await writeAll(client, h, encoder.encode("x"));
      expect(await readError(client, h)).toBe("ECONNRESET");
    });
  });

  test("silent destination stays open; guest close cancels it", async () => {
    await withWisp(async (client, diagnostics) => {
      const h = await connect(client, "fixture.internal.test", 13);
      await Bun.sleep(1500);
      expect(await client.call({ op: "read", handle: h, cap: 10 })).toBe(AGAIN);
      expect(await client.call({ op: "close", handle: h })).toBe(0);
      const h2 = await connect(client, "fixture.internal.test", 7);
      await writeAll(client, h2, encoder.encode("ok"));
      expect(decoder.decode((await readUntil(client, h2, 2)).bytes)).toBe("ok");
      expect(kinds(diagnostics).has("session-lost")).toBe(false);
    });
  });

  test("slow reader: bounded receive queue fails the stream explicitly with an intact prefix", async () => {
    await withWisp(
      async (client, diagnostics) => {
        const h = await connect(client, "fixture.internal.test", 11);
        await writeAll(client, h, encoder.encode("64\n"));
        await Bun.sleep(1500); // guest does not read while the server pushes
        const r = await readUntil(client, h);
        expect(r.end).toBe("error");
        expect(r.error.code).toBe("ECONNRESET");
        const expected = Buffer.from(pattern(1 << 20));
        for (let at = 0; at < r.bytes.length; at += 1 << 20) {
          const part = r.bytes.subarray(at, at + (1 << 20));
          expect(Buffer.compare(part, expected.subarray(0, part.length))).toBe(0);
        }
        expect(kinds(diagnostics).has("receive-overflow")).toBe(true);
        console.log(`slow reader: ${r.bytes.length} bytes delivered before explicit failure`);
      },
      { limits: { receiveBytes: 4 << 20 } },
    );
  });

  test("steady reader below the push rate: record outcome for 64 MiB", async () => {
    await withWisp(async (client, diagnostics) => {
      const h = await connect(client, "fixture.internal.test", 11);
      await writeAll(client, h, encoder.encode("64\n"));
      const started = performance.now();
      const r = await readUntil(client, h, Infinity, 0);
      const seconds = (performance.now() - started) / 1000;
      console.log(
        `steady reader: end=${r.end} bytes=${r.bytes.length} in ${seconds.toFixed(1)}s overflow=${kinds(diagnostics).has("receive-overflow")}`,
      );
    });
  });

  test("32 concurrent streams each echo 1 MiB intact", async () => {
    await withWisp(async (client) => {
      const handles = await connectMany(client, 32, 7);
      const echoes: Promise<void>[] = [];
      for (const [i, h] of handles.entries()) echoes.push(echoIntact(client, h, (1 << 20) + i));
      await Promise.all(echoes);
    });
  });

  test("wrong credentials fail connect with EACCES", async () => {
    await withWisp(
      async (client) => {
        const h = await connect(client, "fixture.internal.test", 7);
        expect(await readError(client, h)).toBe("EACCES");
      },
      { creds: "wrong" },
    );
  });

  test("another client's malformed handshake does not disturb a live session", async () => {
    await withWisp(async (client) => {
      const h = await connect(client, "fixture.internal.test", 7);
      const ws = new WebSocket(B, ["wisp-v2"]);
      await new Promise((r) => (ws.onopen = r));
      await Bun.sleep(100);
      ws.send(Uint8Array.of(5, 0, 0, 0, 0, 2, 0, 2, 0, 0, 0, 0));
      await Bun.sleep(500);
      await writeAll(client, h, encoder.encode("alive"));
      expect(decoder.decode((await readUntil(client, h, 5)).bytes)).toBe("alive");
    });
  });

  test("session loss wakes every stream with ECONNRESET; next connect opens a new generation", async () => {
    await withWisp(async (client, diagnostics) => {
      const handles = await connectMany(client, 4, 13);
      Bun.spawnSync(["docker", "restart", "-t", "0", "wisp-qual-epoxy-b"]);
      for (const h of handles) expect(await readError(client, h)).toBe("ECONNRESET");
      expect(seen(diagnostics, "session-lost", 1)).toBe(true);
      await waitFor(echoOnce.bind(null, client), Boolean, 30_000);
      expect(seen(diagnostics, "session-open", 2)).toBe(true);
    });
  }, 60_000);
});
