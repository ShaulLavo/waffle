// F13 diagnostic only: never committed to a PR. Posts short lines on a BroadcastChannel that the
// page echoes to its console, so a Playwright harness sees causes from nested workers too.
let channel: BroadcastChannel | undefined;
let sent = 0;
const counts = new Map<string, number>();
const started = typeof performance !== "undefined" ? performance.now() : 0;

function where(): string {
  if (typeof document !== "undefined") return "page";
  return (globalThis as { name?: string }).name || "worker";
}

export function f13Diag(kind: string, line: string): void {
  const n = (counts.get(kind) ?? 0) + 1;
  counts.set(kind, n);
  if (n > 40 && n % 500 !== 0) return;
  if (sent > 600) return;
  sent++;
  try {
    channel ??= new BroadcastChannel("waffle-f13-diag");
    const t = Math.round(performance.now() - started);
    channel.postMessage(`[F13] ${where()} +${t}ms ${kind}#${n} ${line}`.slice(0, 480));
  } catch {}
}

export function f13Stack(): string {
  const stack = new Error().stack ?? "";
  return stack
    .split("\n")
    .slice(2, 9)
    .map((frame) => frame.trim().replace(/\(?(https?|file):\/\/[^)]*\/([^/)]+)\)?/, "@$2"))
    .join(" < ");
}

/** Page side: echo every diagnostic line to the page console. */
export function f13Listen(): void {
  if (typeof document === "undefined") return;
  try {
    const listener = new BroadcastChannel("waffle-f13-diag");
    listener.onmessage = (event) => console.warn(String(event.data));
    (globalThis as { __f13Listener?: BroadcastChannel }).__f13Listener = listener;
  } catch {}
}
