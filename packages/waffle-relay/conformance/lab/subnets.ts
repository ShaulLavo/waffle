// IPv4 range arithmetic for the lab preflight. Two CIDRs overlap when their networks agree under
// the shorter mask, so a /8 route covers every /24 inside it and two /24s in one /16 do not meet.
// Host routes come from `ip -j -4 route show table all`: every table and route type counts.

interface Cidr {
  readonly base: number;
  readonly mask: number;
}

/** Parses a.b.c.d/n (a bare address is a /32); undefined for anything else, IPv6 included. */
export function cidr(value: string): Cidr | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(value.trim());
  if (!match) return undefined;
  const octets = match.slice(1, 5).map(Number);
  const bits = Number(match[5] ?? 32);
  if (octets.some((octet) => octet > 255) || bits > 32) return undefined;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const address = octets.reduce((sum, octet) => (sum * 256 + octet) >>> 0, 0);
  return { base: (address & mask) >>> 0, mask };
}

/** Whether two IPv4 CIDRs share any address. A value that is not IPv4 overlaps nothing. */
export function overlap(left: string, right: string): boolean {
  const a = cidr(left);
  const b = cidr(right);
  if (!a || !b) return false;
  const mask = (a.mask & b.mask) >>> 0;
  return (a.base & mask) >>> 0 === (b.base & mask) >>> 0;
}

/**
 * Destinations in `ip -j -4 route show table all` output, whatever their type. `default` is
 * skipped; an entry without a usable destination fails the preflight instead of being skipped.
 */
export function routedSubnets(json: string): string[] {
  let routes: unknown;
  try {
    routes = JSON.parse(json);
  } catch {
    throw new Error("ip -j route output is not JSON");
  }
  if (!Array.isArray(routes)) throw new Error("ip -j route output is not a list");
  return routes.flatMap((route: unknown, index) => {
    const dst = typeof route === "object" && route ? (route as { dst?: unknown }).dst : undefined;
    if (dst === "default") return [];
    if (typeof dst !== "string" || !cidr(dst))
      throw new Error(`ip -j route entry ${index} has no usable dst: ${JSON.stringify(route)}`);
    return [dst];
  });
}
