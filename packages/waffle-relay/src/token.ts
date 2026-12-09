import { canonicalDestination } from "./tcp-destination.js";
import { record, TcpFailure, type TcpTarget } from "./tcp-protocol.js";

export interface RelayTokenClaims {
  readonly exp: number;
  readonly sub?: string;
  /** TCP scope. Absent, the token keeps the relay's whole TCP allowlist. */
  readonly dst?: readonly TcpTarget[];
  /** UDP scope, with the same keys. Absent, the token grants no UDP. */
  readonly udp?: readonly TcpTarget[];
}
const encoder = new TextEncoder();
const prefix = "waffle-relay-tcp-v1.";
function tokenKey(secret: Uint8Array | string): Promise<CryptoKey> {
  const bytes = typeof secret === "string" ? encoder.encode(secret) : secret;
  if (bytes.length < 32) throw new TypeError("TCP token secret must contain at least 32 bytes");
  return crypto.subtle.importKey(
    "raw",
    new Uint8Array(bytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}
function claimsFrom(value: unknown, now: number): RelayTokenClaims {
  if (
    !record(value) ||
    typeof value.exp !== "number" ||
    !Number.isSafeInteger(value.exp) ||
    value.exp <= now ||
    value.exp > now + 86400
  )
    throw new TcpFailure("relay-auth");
  if (
    value.sub !== undefined &&
    (typeof value.sub !== "string" || !/^[\x21-\x7e]{1,128}$/.test(value.sub))
  )
    throw new TcpFailure("relay-auth");
  const dst = scopeFrom(value.dst);
  const udp = scopeFrom(value.udp);
  return {
    exp: value.exp,
    ...(typeof value.sub === "string" ? { sub: value.sub } : {}),
    ...(dst ? { dst } : {}),
    ...(udp ? { udp } : {}),
  };
}
const maxScope = 128;
function scopeFrom(scope: unknown): TcpTarget[] | undefined {
  if (scope === undefined) return undefined;
  if (!Array.isArray(scope) || scope.length > maxScope) throw new TcpFailure("relay-auth");
  return scope.map((entry: unknown) => {
    if (!record(entry) || typeof entry.host !== "string" || typeof entry.port !== "number")
      throw new TcpFailure("relay-auth");
    return canonicalDestination({ host: entry.host, port: entry.port });
  });
}
export async function mintRelayToken(
  secret: Uint8Array | string,
  claims: RelayTokenClaims,
  now = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(claimsFrom(claims, now))));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await tokenKey(secret),
    encoder.encode(prefix + payload),
  );
  return `v1.${payload}.${base64url(new Uint8Array(signature))}`;
}
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
