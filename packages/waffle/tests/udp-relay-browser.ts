import { createRelayConnect } from "../../waffle-relay/src/tcp-client.js";
import { pageRuntime, registerEgressProgram } from "./egress-page-programs.js";

const decoder = new TextDecoder();
const PROGRAM = "/bin/udp-relay";
const OUTPUT_LIMIT = 4096;
const RUN_DEADLINE_MS = 60_000;

export interface UdpRelayCase {
  /** The relay's HTTP root and a token for it, from the runner. */
  readonly endpoint: string;
  readonly token: string;
  /** The fixture's arguments: the echo's name, address and port. */
  readonly args: readonly string[];
}

export interface UdpRelayReport {
  readonly exit: unknown;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * @browserEntry Runs `libc-udp-relay` in real browser Workers whose process record is the
 * published relay client on the page's own WebSocket and fetch.
 */
export async function runUdpRelayCase(
  source: Uint8Array,
  relayCase: UdpRelayCase,
): Promise<UdpRelayReport> {
  const relay = createRelayConnect({
    endpoint: relayCase.endpoint,
    getToken: () => relayCase.token,
    carriers: ["websocket"],
  });
  const runtime = pageRuntime();
  try {
    const egress = { resolve: relay.resolve, datagram: relay.datagram };
    await registerEgressProgram(runtime, PROGRAM, source, egress);
    const result = await runtime.run(PROGRAM, Array.from(relayCase.args), {
      stdout: { limitBytes: OUTPUT_LIMIT },
      stderr: { limitBytes: OUTPUT_LIMIT },
      deadlineMs: RUN_DEADLINE_MS,
    });
    return {
      exit: result.exit,
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
    };
  } finally {
    await runtime.dispose();
    await relay.close();
  }
}
