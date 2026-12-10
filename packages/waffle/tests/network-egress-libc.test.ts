import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  NetOutboundStream,
  NetOutboundTarget,
  NetworkEgress,
} from "../browser/net/outbound.js";
import type { ProcessEgress } from "../browser/process-broker/network-egress.js";
import {
  releaseWhen,
  runOk,
  withLibcRuntime,
  type Launcher,
  type LibcRuntime,
} from "./libc-egress-runtime.js";

// Real C programs reach the outbound connector through the egress record their process holds.
// tooling/test-wasi-libc.ts builds the fixtures.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const encoder = new TextEncoder();
const EGRESS = "/bin/libc-egress";
const SPAWNER = "/bin/libc-egress-spawner";
const DELAYED = "/bin/libc-egress-delayed";

/** Answers each connect with `tag`, then echoes what the guest writes. */
function taggedEgress(tag: string, calls: NetOutboundTarget[]): NetworkEgress {
  return {
    connect: async (target) => {
      calls.push(target);
      return echoStream(tag, target);
    },
  };
}

function echoStream(tag: string, target: NetOutboundTarget): NetOutboundStream {
  let readable!: ReadableStreamDefaultController<Uint8Array>;
  return {
    remote: { address: target.host, port: target.port, family: "IPv4" },
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        readable = controller;
        controller.enqueue(encoder.encode(tag));
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        readable.enqueue(chunk.slice());
      },
      close() {
        readable.close();
      },
    }),
  };
}

/** The page-side record owner the broker keeps private. */
interface EgressBroker {
  readonly images: { readonly egress: ProcessEgress };
}

/** The broker of the runtime `withRuntime` is running. */
let pageBroker: EgressBroker | undefined;

function withRuntime(
  launchers: readonly Launcher[],
  run: (runtime: LibcRuntime) => Promise<void>,
): Promise<void> {
  return withLibcRuntime(fixtures!, launchers, run, (broker) => {
    pageBroker = broker as unknown as EgressBroker;
  });
}

/** Resolves once the page holds at most `count` spawn-source image records. */
async function imagesSettleTo(count: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (pageBroker!.images.egress.imageCount > count) {
    if (Date.now() > deadline) throw new Error(`image records did not settle to ${count}`);
    await Bun.sleep(5);
  }
}

const plain: Launcher = { path: EGRESS, fixture: "libc-egress.wasm" };

describe.skipIf(!fixtures)("process egress records (bun run test:libc)", () => {
  test("a spawned child uses the record of a parent that has no socket lane", async () => {
    const spawner = new WebAssembly.Module(
      readFileSync(join(fixtures!, "libc-egress-spawner.wasm")),
    );
    expect(
      WebAssembly.Module.imports(spawner).filter((entry) => entry.module === "runtime_net"),
    ).toEqual([]);
    const calls: NetOutboundTarget[] = [];
    const launchers = [
      plain,
      {
        path: SPAWNER,
        fixture: "libc-egress-spawner.wasm",
        egress: taggedEgress("A", calls),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      expect(await runOk(runtime, SPAWNER, [EGRESS, "connect"])).toBe("connect: A\n");
    });
    expect(calls).toEqual([{ host: "198.51.100.7", port: 7000 }]);
  }, 60_000);

  test("exec keeps the record when the new program's launch carries none", async () => {
    const calls: NetOutboundTarget[] = [];
    const launchers = [
      plain,
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", calls),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const out = await runOk(runtime, "/bin/egress-a", ["exec", EGRESS, "connect"]);
      expect(out).toBe("connect: A\n");
    });
    expect(calls).toHaveLength(1);
  }, 60_000);

  test("a fork child connects with its parent's record before and after exec", async () => {
    const calls: NetOutboundTarget[] = [];
    const launchers = [
      plain,
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", calls),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const out = await runOk(runtime, "/bin/egress-a", ["fork", EGRESS]);
      expect(out).toBe("fork-child: A\nconnect: A\nfork: ok\n");
    });
    expect(calls).toHaveLength(2);
  }, 60_000);

  test("a connected descriptor keeps its captured authority after its parent exits", async () => {
    const calls: NetOutboundTarget[] = [];
    const launchers = [
      // The child's own record is empty: its connect fails, the inherited connection works.
      { path: EGRESS, fixture: "libc-egress.wasm", egress: {} },
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", calls),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const out = await runOk(runtime, "/bin/egress-a", ["hold", EGRESS]);
      expect(out).toBe("hold: A\nuse: ok\n");
    });
    expect(calls).toHaveLength(1);
  }, 60_000);

  test("a child keeps the record captured at its spawn after its parent is reaped", async () => {
    const calls: NetOutboundTarget[] = [];
    const delayed = Promise.withResolvers<void>();
    const launchers = [
      plain,
      { path: DELAYED, fixture: "libc-egress.wasm", before: () => delayed.promise },
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", calls),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      // The middle process forks a child that execs the delayed program, then exits; the root
      // reaps it, and only then does the child's new image launch.
      const args = ["reap", EGRESS, "fork-exec", DELAYED];
      const out = await runOk(
        runtime,
        "/bin/egress-a",
        args,
        releaseWhen("reaped", delayed.resolve),
      );
      expect(out).toBe("reaped\nconnect: A\n");
    });
    expect(calls).toHaveLength(1);
  }, 60_000);

  test("a child keeps the record captured at its spawn after its parent execs with another", async () => {
    const callsA: NetOutboundTarget[] = [];
    const callsB: NetOutboundTarget[] = [];
    const delayed = Promise.withResolvers<void>();
    const launchers = [
      {
        path: DELAYED,
        fixture: "libc-egress.wasm",
        // Launch only after the parent's exec'd image has settled and lost its record.
        before: async () => {
          await delayed.promise;
          await imagesSettleTo(1);
        },
      },
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", callsA),
      },
      {
        path: "/bin/egress-b",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("B", callsB),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const args = ["fork-exec", DELAYED, "/bin/egress-b"];
      const out = await runOk(
        runtime,
        "/bin/egress-a",
        args,
        releaseWhen("connect: B", delayed.resolve),
      );
      expect(out).toBe("connect: B\nconnect: A\n");
    });
    expect([callsA.length, callsB.length]).toEqual([1, 1]);
  }, 60_000);

  test("repeated execs keep one image record per live process", async () => {
    const calls: NetOutboundTarget[] = [];
    const launchers = [
      // The probe's launch waits until every exec'd image of its parent has settled.
      { path: DELAYED, fixture: "libc-egress.wasm", before: () => imagesSettleTo(1) },
      plain,
      { path: "/bin/egress-a", fixture: "libc-egress.wasm", egress: taggedEgress("A", calls) },
    ];
    await withRuntime(launchers, async (runtime) => {
      const execs = ["exec", EGRESS, "exec", EGRESS, "exec", EGRESS, "exec", EGRESS];
      const args = execs.concat(["reap", DELAYED, "connect"]);
      const out = await runOk(runtime, "/bin/egress-a", args);
      expect(out).toBe("connect: A\nreaped\n");
    });
    expect(calls).toHaveLength(1);
  }, 60_000);

  test("a refused second launch leaves the process's record unchanged", async () => {
    const callsA: NetOutboundTarget[] = [];
    const callsB: NetOutboundTarget[] = [];
    const launchers = [
      plain,
      {
        path: "/bin/egress-a",
        fixture: "libc-egress.wasm",
        egress: taggedEgress("A", callsA),
        duplicate: taggedEgress("B", callsB),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const out = await runOk(runtime, "/bin/egress-a", ["exec", EGRESS, "connect"]);
      expect(out).toBe("connect: A\n");
    });
    expect([callsA.length, callsB.length]).toEqual([1, 0]);
  }, 60_000);

  test("two process roots with different records each connect through their own", async () => {
    const callsA: NetOutboundTarget[] = [];
    const callsB: NetOutboundTarget[] = [];
    const spawner = "libc-egress-spawner.wasm";
    const launchers = [
      plain,
      {
        path: "/bin/spawner-a",
        fixture: spawner,
        egress: taggedEgress("A", callsA),
      },
      {
        path: "/bin/spawner-b",
        fixture: spawner,
        egress: taggedEgress("B", callsB),
      },
    ];
    await withRuntime(launchers, async (runtime) => {
      const [a, b] = await Promise.all([
        runOk(runtime, "/bin/spawner-a", [EGRESS, "connect"]),
        runOk(runtime, "/bin/spawner-b", [EGRESS, "connect"]),
      ]);
      expect([a, b]).toEqual(["connect: A\n", "connect: B\n"]);
    });
    expect([callsA.length, callsB.length]).toEqual([1, 1]);
  }, 60_000);
});
