// The `resolve` egress the libc DNS rows run with. Each record answers from its own lab zone
// over a transport: real host UDP to a lab DNS server under Bun, or the lab in the page itself
// in browsers. Every exchange is recorded with the tag of the record that made it.
import type { NetworkEgress } from "../browser/net/outbound.js";
import { answer, libcZone, questionOf, type Zone } from "./dns-lab.js";

/** One exchange the forwarder asked a record's `resolve` for. */
export interface DnsCall {
  readonly tag: string;
  readonly name: string;
  readonly type: number;
  aborted: boolean;
}

/** Carries one query to the lab serving `zone` and its response back. */
export interface DnsTransport {
  exchange(zone: Zone, query: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
  dispose(): void;
}

function abortError(): Error {
  return new Error("the exchange was aborted");
}

/** The lab in the page: each answer arrives in a later task, after the entry's delay. */
export function pageDnsTransport(): DnsTransport {
  return {
    exchange(zone, query, signal) {
      return new Promise((resolve, reject) => {
        const answered = answer(zone, query);
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        const timer = answered
          ? setTimeout(() => {
              signal.removeEventListener("abort", onAbort);
              resolve(answered.message);
            }, answered.delayMs)
          : undefined;
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    dispose() {},
  };
}

export class DnsWorld {
  readonly calls: DnsCall[] = [];

  constructor(private readonly transport: DnsTransport) {}

  /** A record whose `resolve` asks the zone in which who.test is `who`. */
  egress(tag: string, who: string): NetworkEgress {
    const zone = libcZone(who);
    return {
      resolve: (query, signal) => {
        const { name, type } = questionOf(query);
        const call: DnsCall = { tag, name, type, aborted: false };
        this.calls.push(call);
        signal.addEventListener("abort", () => (call.aborted = true), { once: true });
        return this.transport.exchange(zone, query, signal);
      },
    };
  }

  callsFor(name: string): DnsCall[] {
    return this.calls.filter((call) => call.name === name);
  }

  /** Resolves true once `ready()` holds, or false after `timeoutMs`. */
  async until(ready: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
  }

  dispose(): void {
    this.transport.dispose();
  }
}
