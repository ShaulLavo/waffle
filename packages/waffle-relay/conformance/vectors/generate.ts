// Generates the checked-in protocol vectors from the TypeScript implementation. The native server
// reads the JSON files; `vectors.test.ts` fails when the TypeScript code and the files disagree.
//   bun conformance/vectors/generate.ts          rewrite the files
//   bun conformance/vectors/generate.ts --check  exit 1 on any difference
import { readFileSync, writeFileSync } from "node:fs";
import { mintRelayToken } from "../../src/token.ts";
import { canonicalDestination } from "../../src/tcp-destination.ts";
import { createHmac } from "node:crypto";
import {
  connectError,
  encodeOpenHeader,
  frameCredit,
  frameData,
  parseOpen,
  type TcpErrorCode,
} from "../../src/tcp-protocol.ts";
import { encodeStreamFrame } from "../../src/tcp-frame-stream.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const NOW = 1_900_000_000;
const SECRET = "conformance-vector-secret-0123456789abcdef";

async function tokens() {
  const valid = [
    { exp: NOW + 60 },
    { exp: NOW + 86400, sub: "subject-1" },
    { exp: NOW + 600, dst: [{ host: "DB.Example.", port: 5432 }] },
    {
      exp: NOW + 600,
      sub: "s",
      dst: [
        { host: "::ffff:10.0.0.1", port: 80 },
        { host: "a.example", port: 443 },
      ],
    },
    // An issued UDP-only grant: an explicit empty TCP scope beside the UDP scope.
    { exp: NOW + 600, sub: "u", dst: [], udp: [{ host: "DNS.Example.", port: 53 }] },
    // A UDP scope with the TCP scope absent: the relay's TCP allowlist plus this UDP key.
    { exp: NOW + 600, udp: [{ host: "8.8.8.8", port: 53 }] },
  ];
  const minted = [];
  for (const claims of valid) {
    const token = await mintRelayToken(SECRET, claims, NOW);
    const verified: unknown = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    minted.push({ claims, token, verified });
  }
  const good = minted[1]!.token;
  const [, payload, mac] = good.split(".");
  const invalid: { label: string; token: string }[] = [
    { label: "wrong-version", token: `v2.${payload}.${mac}` },
    { label: "missing-part", token: `v1.${payload}` },
    { label: "bad-mac", token: `v1.${payload}.${mac!.slice(0, -2)}AA` },
    { label: "padded-base64", token: `v1.${payload}=.${mac}` },
    { label: "garbage", token: "v1.abc.def" },
    { label: "expired-at-now", token: sign({ exp: NOW }) },
    { label: "beyond-24h", token: sign({ exp: NOW + 86401 }) },
    { label: "non-integer-exp", token: sign({ exp: NOW + 0.5 }) },
    { label: "bad-sub", token: sign({ exp: NOW + 60, sub: "has space" }) },
    { label: "bad-dst", token: sign({ exp: NOW + 60, dst: [{ host: "a@b", port: 1 }] }) },
    { label: "bad-udp", token: sign({ exp: NOW + 60, udp: [{ host: "a@b", port: 1 }] }) },
    { label: "null-udp", token: sign({ exp: NOW + 60, udp: null }) },
  ];
  return {
    secret: SECRET,
    now: NOW,
    valid: minted,
    invalid: invalid.map((entry) => ({ ...entry, result: "relay-auth" })),
  };
}

/** Signs arbitrary claims as the spec describes, bypassing the minting validation. */
function sign(claims: unknown): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", SECRET)
    .update(`waffle-relay-tcp-v1.${payload}`)
    .digest("base64url");
  return `v1.${payload}.${signature}`;
}

function destinations() {
  const inputs: [string, number][] = [
    ["db.example", 5432],
    ["DB.Example.", 5432],
    ["bücher.example", 80],
    ["xn--bcher-kva.example", 80],
    ["127.0.0.1", 80],
    ["10.0.0.1.", 80],
    ["0x7f.1", 80],
    ["0177.0.0.1", 80],
    ["2130706433", 80],
    ["127.1", 80],
    ["::1", 80],
    ["[::1]", 80],
    ["::FFFF:127.0.0.1", 80],
    ["::ffff:7f00:1", 80],
    ["2001:DB8::0:1", 443],
    ["fe80::1%eth0", 80],
    ["user@db.example", 80],
    ["db.example:80", 80],
    ["db.example/path", 80],
    [" db.example", 80],
    ["a..example", 80],
    ["-bad.example", 80],
    ["under_score.example", 80],
    ["db.example..", 80],
    ["", 80],
    ["db.example", 0],
    ["db.example", 65536],
    ["db.example", 80.5],
    ["x".repeat(64) + ".example", 80],
  ];
  return inputs.map(([host, port]) => {
    try {
      return { input: { host, port }, canonical: canonicalDestination({ host, port }) };
    } catch {
      return { input: { host, port }, result: "destination-denied" };
    }
  });
}

function frames() {
  const data = Uint8Array.of(1, 2, 3);
  const valid = {
    websocket: { data: hex(frameData(data)), fin: "01", credit: hex(frameCredit(65536)) },
    webtransport: {
      data: hex(encodeStreamFrame({ kind: "data", bytes: data })),
      fin: hex(encodeStreamFrame({ kind: "fin" })),
      credit: hex(encodeStreamFrame({ kind: "credit", bytes: 65536 })),
    },
    payload: hex(data),
  };
  // Rejected by the decoder or by the stream state (zero credit); the wire rows assert each one.
  const invalidWebSocket = ["", "03", "00", "0102", "0201", "0200000000", "020000000100", "09"];
  return {
    valid,
    invalid: {
      websocket: invalidWebSocket.map((frame) => ({ frame, result: "close 1008" })),
      webtransport: ["0000000000", "0000010001", "0200000000", "09", "0101"].map((frame) => ({
        frame,
        result: "protocol error, application code 3",
      })),
    },
  };
}

function open() {
  const request = { v: 1, token: "t", host: "bücher.example", port: 80, window: 262144 } as const;
  const encoded = encodeOpenHeader(request);
  const pinned = { ...request, host: "93.184.216.34", names: ["a.example", "b.example"] };
  if (JSON.stringify(parseOpen(JSON.stringify(pinned))) !== JSON.stringify(pinned))
    throw new Error("pinned open did not round-trip");
  const invalid: [string, string][] = [
    ["names-not-array", JSON.stringify({ ...pinned, names: "a.example" })],
    ["names-null", JSON.stringify({ ...pinned, names: null })],
    ["names-non-string", JSON.stringify({ ...pinned, names: [1] })],
    ["names-three", JSON.stringify({ ...pinned, names: ["a.example", "b.example", "c.example"] })],
    ["names-empty", JSON.stringify({ ...pinned, names: [] })],
    ["names-empty-named-host", JSON.stringify({ ...request, names: [] })],
    ["missing-window", JSON.stringify({ v: 1, token: "t", host: "a.example", port: 80 })],
    ["window-below-16384", JSON.stringify({ ...request, window: 16383 })],
    ["window-above-262144", JSON.stringify({ ...request, window: 262145 })],
    ["version-2", JSON.stringify({ ...request, v: 2 })],
    ["not-json", "{not json"],
    ["array", "[]"],
  ];
  for (const [label, text] of invalid) {
    let parsed = true;
    try {
      parseOpen(text);
    } catch {
      parsed = false;
    }
    if (parsed) throw new Error(`invalid open ${label} parsed`);
  }
  return {
    request,
    pinned,
    webtransportEncoding: hex(encoded),
    maxOpenBytes: 8192,
    invalid: invalid.map(([label, text]) => ({ label, text, result: "protocol" })),
  };
}

function codes() {
  const open: TcpErrorCode[] = [
    "relay-auth",
    "relay-origin",
    "destination-denied",
    "limit",
    "dns-failed",
    "target-refused",
    "target-timeout",
    "target-unreachable",
    "protocol",
  ];
  return {
    openErrors: Object.fromEntries(open.map((code) => [code, connectError(code).code])),
    resets: {
      "target-reset": { websocket: 4001, webtransport: 1, errno: "ECONNRESET" },
      "idle-timeout": { websocket: 4002, webtransport: 2, errno: "ECONNRESET" },
      "relay-limit": { websocket: 4003, webtransport: 3, errno: "ECONNRESET" },
      "drain-expired": { websocket: 4003, webtransport: 3, errno: "ECONNRESET" },
      shutdown: { websocket: 4004, webtransport: 4, errno: "ECONNRESET" },
      protocol: { websocket: 1008, webtransport: 3, errno: "ECONNRESET" },
      graceful: { websocket: 1000, webtransport: null, errno: null },
    },
  };
}

export async function vectors(): Promise<Record<string, unknown>> {
  return {
    "tokens.json": await tokens(),
    "destinations.json": { vectors: destinations() },
    "frames.json": frames(),
    "open.json": open(),
    "codes.json": codes(),
  };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const [name, value] of Object.entries(await vectors())) {
    const file = new URL(name, import.meta.url);
    const text = JSON.stringify(value, null, 2) + "\n";
    if (!check) writeFileSync(file, text);
    else if (readFileSync(file, "utf8") !== text) {
      stale++;
      process.stderr.write(`${name} is stale; run bun conformance/vectors/generate.ts\n`);
    }
  }
  process.exitCode = stale ? 1 : 0;
}
