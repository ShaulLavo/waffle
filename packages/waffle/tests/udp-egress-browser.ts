import type { NetworkEgress } from "../browser/net/outbound.js";
import { createRuntime } from "../runtime.js";
import { UDP, udpCases } from "./udp-egress-cases.js";
import { pageTransport, UdpEgressWorld } from "./udp-egress-world.js";

const decoder = new TextDecoder();
const CLOSE_WAIT_MS = 30_000;
const OUTPUT_LIMIT = 4096;
const RUN_DEADLINE_MS = 60_000;
/** The commit case prints this once its committed datagrams fill. */
const GATE_RELEASE = "full";

export interface UdpCaseReport {
  readonly name: string;
  readonly exit: unknown;
  readonly stdout: string;
  readonly stderr: string;
  readonly tags: readonly string[];
  readonly closed: boolean;
}

/**
 * @browserEntry Runs one `libc-udp-egress` case in real browser Workers: the C client reaches
 * in-page peers through the datagram egress of its process's record.
 */
export async function runUdpEgressCase(
  name: string,
  udp: Uint8Array,
  spawner: Uint8Array,
): Promise<UdpCaseReport> {
  const udpCase = udpCases.find((candidate) => candidate.name === name);
  if (!udpCase) throw new Error(`unknown case ${name}`);
  const world = new UdpEgressWorld(pageTransport());
  await world.start();
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  });
  const worker = new URL("/preview1-worker.js", location.href).href;
  const records = new Map<string, NetworkEgress>();
  const recordOf = (tag: string) => {
    const record = records.get(tag) ?? world.egress(tag);
    records.set(tag, record);
    return record;
  };
  try {
    for (const program of udpCase.programs) {
      const source = program.spawner ? spawner : udp;
      const record = program.tag === undefined ? undefined : recordOf(program.tag);
      const adapter = `egress:${program.path}`;
      runtime.registerAdapter(adapter, (context, service) =>
        service.launchWorker(context, {
          worker,
          ...(record ? { networkEgress: record } : {}),
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        }),
      );
      runtime.registerProgram(program.path, { adapter, source });
      await runtime.filesystem.writeFile(program.path, source, { mode: 0o755 });
    }
    if (udpCase.gate) world.closeGate();
    let seen = "";
    const result = await runtime.run(udpCase.path ?? UDP, Array.from(udpCase.args), {
      stdout: {
        limitBytes: OUTPUT_LIMIT,
        onChunk: (bytes): undefined => {
          seen += decoder.decode(bytes);
          if (seen.includes(GATE_RELEASE)) world.openGate();
        },
      },
      stderr: { limitBytes: OUTPUT_LIMIT },
      deadlineMs: RUN_DEADLINE_MS,
    });
    const closed = await world.allClosed(CLOSE_WAIT_MS);
    return {
      name,
      exit: result.exit,
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      tags: world.opened.map((entry) => entry.tag),
      closed,
    };
  } finally {
    await runtime.dispose();
    world.dispose();
  }
}
