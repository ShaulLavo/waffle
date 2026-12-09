import { canonicalOrigin } from "./tcp-destination.js";
import type { RelayFetch } from "./tcp-protocol.js";

/**
 * Node/Bun send no page Origin on fetch. Trusted host code passes this as the relay client's
 * `fetch` so the relay's HTTP routes (`resolve`, WebTransport discovery) see the exact page origin.
 */
export function createNodeFetch(origin: string): RelayFetch {
  const selected = canonicalOrigin(origin);
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("origin", selected);
    return fetch(url, { ...init, headers });
  };
}
