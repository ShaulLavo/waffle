// Protocol v1 tokens minted from the reference text, not from the package's helper:
// v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256("waffle-relay-tcp-v1." + payload))>.
import { createHmac } from "node:crypto";

export interface Claims {
  readonly exp?: number;
  readonly sub?: string;
  readonly dst?: readonly { readonly host: string; readonly port: number }[];
  readonly udp?: readonly { readonly host: string; readonly port: number }[];
}

export function mint(secret: string, claims: Claims = {}): string {
  const body = { exp: claims.exp ?? Math.floor(Date.now() / 1000) + 3600, ...claims };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  const mac = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`waffle-relay-tcp-v1.${payload}`)
    .digest("base64url");
  return `v1.${payload}.${mac}`;
}
