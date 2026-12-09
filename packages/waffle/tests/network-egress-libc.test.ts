import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  NetOutboundStream,
  NetOutboundTarget,
  NetworkEgress,
} from "../browser/net/outbound.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { ProcessEgress } from "../browser/process-broker/network-egress.js";
import type { ProcessHandle } from "../proc/types.js";
import { createRuntime, type ProcessService, type RuntimeProcessContext } from "../runtime.js";

// Real C programs reach the outbound connector through the egress record their process holds.
// tooling/test-wasi-libc.ts builds the fixtures.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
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

interface Launcher {
  /** Program path to register, the fixture it runs, and the record its launch carries. */
  readonly path: string;
  readonly fixture: string;
  readonly egress?: NetworkEgress;
  /** The launch waits for this, so a test can change the parent first. */
  readonly before?: () => Promise<void>;
  /** A second launch of the same process with this record, which the page must refuse. */
  readonly duplicate?: NetworkEgress;
}

function launchRequest(context: RuntimeProcessContext) {
  return {
    module: context.module,
    args: context.request.argv,
    env: context.request.env,
    interruptible: context.interruptible,
  };
}

async function launch(
  launcher: Launcher,
  worker: string,
  context: RuntimeProcessContext,
  service: ProcessService,
): Promise<ProcessHandle> {
  await launcher.before?.();
  const request = launchRequest(context);
  const handle = await service.launchWorker(context, {
    worker,
    ...(launcher.egress ? { networkEgress: launcher.egress } : {}),
    request,
  });
  if (!launcher.duplicate) return handle;
  const refused = Promise.resolve()
    .then(() =>
      service.launchWorker(context, {
        worker,
        networkEgress: launcher.duplicate,
        request,
      }),
    )
    .then(
      () => false,
      () => true,
    );
  expect(await refused).toBe(true);
  return handle;
}

async function withRuntime(
  launchers: readonly Launcher[],
  run: (runtime: ReturnType<typeof createRuntime>) => Promise<void>,
): Promise<void> {
  const runtime = createRuntime({
    processHost: (options) => {
      const created = new BrowserProcessBroker(options);
      pageBroker = created as unknown as EgressBroker;
      return created;
    },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      notification: new URL("../browser/notification-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  });
  const worker = new URL("../browser/preview1-worker.ts", import.meta.url).href;
  try {
    for (const launcher of launchers) {
      const source = new Uint8Array(readFileSync(join(fixtures!, launcher.fixture)));
      const adapter = `egress:${launcher.path}`;
      runtime.registerAdapter(adapter, (context, service) =>
        launch(launcher, worker, context, service),
      );
      runtime.registerProgram(launcher.path, { adapter, source });
      await runtime.filesystem.writeFile(launcher.path, source, {
        mode: 0o755,
      });
    }
    await run(runtime);
  } finally {
    await runtime.dispose();
  }
}

async function runOk(
  runtime: ReturnType<typeof createRuntime>,
  path: string,
  args: readonly string[],
  onStdout?: (text: string) => void,
): Promise<string> {
  let seen = "";
  const onChunk = (bytes: Uint8Array): undefined => {
    seen += decoder.decode(bytes);
    onStdout?.(seen);
  };
  const { exit, stdout, stderr } = await runtime.run(path, Array.from(args), {
    stdout: { limitBytes: 4096, onChunk },
    stderr: { limitBytes: 4096 },
    deadlineMs: 60_000,
  });
  expect(decoder.decode(stderr.bytes)).toBe("");
  expect(exit).toMatchObject({ kind: "exited", code: 0 });
  return decoder.decode(stdout.bytes);
}

/** The page-side record owner the broker keeps private. */
interface EgressBroker {
  readonly images: { readonly egress: ProcessEgress };
}

/** The broker of the runtime `withRuntime` is running. */
let pageBroker: EgressBroker | undefined;

/** Resolves once the page holds at most `count` spawn-source image records. */
async function imagesSettleTo(count: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (pageBroker!.images.egress.imageCount > count) {
    if (Date.now() > deadline) throw new Error(`image records did not settle to ${count}`);
    await Bun.sleep(5);
  }
}

/** A stdout watcher that opens `gate` once the output contains `text`. */
function releaseWhen(text: string, gate: { resolve(): void }): (seen: string) => void {
  return (seen) => {
    if (seen.includes(text)) gate.resolve();
  };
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
      const out = await runOk(runtime, "/bin/egress-a", args, releaseWhen("reaped", delayed));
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
      const out = await runOk(runtime, "/bin/egress-a", args, releaseWhen("connect: B", delayed));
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
