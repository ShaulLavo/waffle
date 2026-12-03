// Preloaded into the TypeScript server wrapper: holds its first discovery request until the
// certificate is older than the rotation interval, so that request starts a rotation and is answered
// with no endpoint.
const send = globalThis.fetch;
let held = false;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (!held) {
    held = true;
    await new Promise((resolve) => setTimeout(resolve, 2200));
  }
  return send(input, init);
}) as typeof fetch;
