import { createPrivateKey, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { base64url } from "./token.js";

export interface CertificateMaterial {
  readonly cert: string;
  readonly key: string;
  readonly starts: number;
  readonly expires: number;
  readonly hash: { readonly algorithm: "sha-256"; readonly value: string };
}

export interface OperatorCertificateInput {
  readonly cert: string;
  readonly key: string;
}

export function parseOperatorCertificate(
  value: OperatorCertificateInput,
  hostname: string,
  now = Date.now(),
): CertificateMaterial {
  const { cert, key } = value;
  let parsed: X509Certificate;
  try {
    parsed = new X509Certificate(cert);
  } catch {
    throw new TypeError("Invalid WebTransport certificate");
  }
  const starts = Date.parse(parsed.validFrom);
  const expires = Date.parse(parsed.validTo);
  if (!Number.isFinite(starts) || !Number.isFinite(expires) || now < starts || now >= expires)
    throw new TypeError("Invalid WebTransport certificate validity");
  if (!certificateMatchesHostname(parsed, hostname))
    throw new TypeError("WebTransport certificate does not match advertised hostname");
  let matches: boolean;
  try {
    matches = parsed.checkPrivateKey(createPrivateKey(key));
  } catch {
    throw new TypeError("Invalid WebTransport private key");
  }
  if (!matches) throw new TypeError("WebTransport certificate and key do not match");
  return Object.freeze({
    cert,
    key,
    starts,
    expires,
    hash: Object.freeze({ algorithm: "sha-256" as const, value: "" }),
  });
}

function certificateMatchesHostname(certificate: X509Certificate, hostname: string): boolean {
  return Boolean(isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname));
}

/** Rotating certificates live 13 days, inside WebTransport's 14-day limit for hash-pinned certificates. */
const certificateDays = 13;
const encoder = new TextEncoder();
/** The ecdsa-with-SHA256 algorithm (1.2.840.10045.4.3.2), which takes no parameters. */
const ecdsaWithSha256 = sequence(objectIdentifier(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
/** The commonName attribute type (2.5.4.3). */
const commonName = objectIdentifier(0x55, 0x04, 0x03);
/**
 * The certificate's extensions: basicConstraints (2.5.29.19), not a CA. QUIC's certificate parser
 * refuses a version 3 certificate that has no extensions block.
 */
const extensions = node(
  0xa3,
  sequence(sequence(objectIdentifier(0x55, 0x1d, 0x13), node(0x04, sequence()))),
);

/**
 * Creates a self-signed ECDSA P-256 X.509v3 certificate for hash-pinned WebTransport, in process:
 * WebCrypto makes and signs with the key, and the certificate is encoded here as DER.
 */
export async function createCertificate(
  signal?: AbortSignal,
  now = Date.now(),
): Promise<CertificateMaterial> {
  signal?.throwIfAborted();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const privateKey = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  const starts = Math.floor(now / 1000) * 1000;
  const serial = crypto.getRandomValues(new Uint8Array(16));
  // A positive serial of exactly 16 bytes.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const subject = name("waffle-relay");
  const tbs = sequence(
    node(0xa0, integer(Uint8Array.of(2))),
    integer(serial),
    ecdsaWithSha256,
    subject,
    sequence(time(starts), time(starts + certificateDays * 86_400_000)),
    subject,
    publicKey,
    extensions,
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, tbs),
  );
  const der = sequence(
    tbs,
    ecdsaWithSha256,
    node(0x03, concat([Uint8Array.of(0), ecdsaSignature(signature)])),
  );
  signal?.throwIfAborted();
  const cert = pem("CERTIFICATE", der);
  const parsed = new X509Certificate(cert);
  const digest = await crypto.subtle.digest("SHA-256", der);
  return {
    cert,
    key: pem("PRIVATE KEY", privateKey),
    starts: Date.parse(parsed.validFrom),
    expires: Date.parse(parsed.validTo),
    hash: { algorithm: "sha-256", value: base64url(new Uint8Array(digest)) },
  };
}

/** DER output, backed by a plain ArrayBuffer so WebCrypto accepts it. */
type Bytes = Uint8Array<ArrayBuffer>;
function concat(parts: readonly Uint8Array[]): Bytes {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
/** One DER element: tag, definite length, content. */
function node(tag: number, content: Uint8Array): Bytes {
  if (content.length < 0x80) return concat([Uint8Array.of(tag, content.length), content]);
  const length: number[] = [];
  for (let rest = content.length; rest > 0; rest = Math.floor(rest / 256))
    length.unshift(rest % 256);
  return concat([Uint8Array.of(tag, 0x80 | length.length), Uint8Array.from(length), content]);
}
function sequence(...parts: Uint8Array[]): Bytes {
  return node(0x30, concat(parts));
}
function objectIdentifier(...encoded: number[]): Bytes {
  return node(0x06, Uint8Array.from(encoded));
}
/** A non-negative INTEGER from big-endian magnitude bytes. */
function integer(magnitude: Uint8Array): Bytes {
  let start = 0;
  while (start < magnitude.length - 1 && magnitude[start] === 0) start++;
  const trimmed = magnitude.subarray(start);
  const sign = (trimmed[0] ?? 0) & 0x80 ? Uint8Array.of(0) : new Uint8Array(0);
  return node(0x02, concat([sign, trimmed]));
}
function name(common: string): Bytes {
  return sequence(node(0x31, sequence(commonName, node(0x0c, encoder.encode(common)))));
}
/** UTCTime through 2049 and GeneralizedTime after, as RFC 5280 requires, to the second. */
function time(ms: number): Bytes {
  const digits = new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, "");
  if (digits.slice(0, 4) < "2050") return node(0x17, encoder.encode(digits.slice(2)));
  return node(0x18, encoder.encode(digits));
}
/** WebCrypto's ECDSA signature is r and s concatenated; X.509 carries them as a DER pair. */
function ecdsaSignature(raw: Uint8Array): Bytes {
  const half = raw.length / 2;
  return sequence(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
}
function pem(label: string, der: Uint8Array): string {
  const lines =
    Buffer.from(der)
      .toString("base64")
      .match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${label}-----`].concat(lines, [`-----END ${label}-----`, ""]).join("\n");
}
