import { createRuntime, type Runtime } from "../runtime.js";
import type { ProcessFilesystem } from "../browser/process-broker/contracts.js";
import { connectRuntimeView } from "../vfs/public/view.js";
import { createProcessVfsIdentity, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { poisonMessageChannel } from "./fixtures/poison-message-channel.js";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function checkReply(reply: Int32Array, label: string): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (Atomics.load(reply, 0) === 0) {
    check(performance.now() < deadline, `${label} did not reply`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(Atomics.load(reply, 1) === 0, `${label} reply was ${Atomics.load(reply, 1)}`);
}

function childIdentityWithPoisonedSharedBuffer(parent: VfsIdentity): VfsIdentity {
  const NativeBuffer = globalThis.SharedArrayBuffer;
  Reflect.set(
    globalThis,
    "SharedArrayBuffer",
    class {
      constructor() {
        throw new Error("guest SharedArrayBuffer used by host filesystem identity");
      }
    },
  );
  try {
    return createProcessVfsIdentity(parent);
  } finally {
    globalThis.SharedArrayBuffer = NativeBuffer;
  }
}

async function filesystemLanes(runtime: Runtime, transport: ProcessFilesystem): Promise<void> {
  const connection = runtime.filesystem.fork();
  const { connectSibling, detachSibling, stageSuccessor } = transport;
  try {
    check(connectSibling && detachSibling && stageSuccessor, "missing filesystem transport");
    const child = childIdentityWithPoisonedSharedBuffer(connection);
    transport.connect(child).port.close();
    transport.reap(child);
    const sibling = connectSibling(connection);
    sibling.port.close();
    detachSibling(sibling);
    check(sibling.pid === connection.pid, "sibling did not inherit its process identity");
    const staged = await stageSuccessor(connection, []);
    try {
      const successor = transport.connect(staged.identity);
      successor.port.close();
      check(successor.posixOwner === connection.posixOwner, "exec lost its filesystem owner");
    } finally {
      await staged.rollback();
    }
  } finally {
    connection.port.close();
    runtime.filesystem.reap(connection);
  }
}

async function runtimeView(runtime: Runtime): Promise<void> {
  const root = await runtime.filesystem.root("/");
  let view: Awaited<ReturnType<typeof connectRuntimeView>> | undefined;
  try {
    view = await connectRuntimeView(
      runtime.createViewPort({ filesystem: { root, writable: false } }),
    );
    const result = await view.filesystem?.readFile("note");
    check(
      result && new TextDecoder().decode(result.bytes) === "native transport",
      "runtime view did not read its granted root",
    );
  } finally {
    view?.disconnect();
    await root.close();
  }
}

async function notificationRoundTrip(): Promise<void> {
  const { createNotificationBridge } = await import("../browser/notification-relay.js");
  const bridge = createNotificationBridge("/notification-worker.js");
  try {
    const { port } = bridge.connection;
    const reply = new Promise<string>((resolve) => {
      port.onmessage = ({ data }) => resolve(data.type);
    });
    port.postMessage({ type: "arm", words: [] });
    check((await reply) === "armed", "notification relay did not arm");
  } finally {
    await bridge.dispose();
  }
}

async function listenRoundTrip(runtime: Runtime): Promise<void> {
  const { createPreview1Network } = await import("../browser/preview1-network.js");
  const launch = await createPreview1Network(runtime, {
    sockets: [{ fd: 3, socket: { listen: { host: "127.0.0.1", port: 0 } } }],
  });
  check(launch, "missing Preview 1 network helper");
  try {
    const reply = new SharedArrayBuffer(12);
    launch.connection.port.postMessage({
      type: "tcp-listen",
      id: 1,
      host: "localhost",
      port: 0,
      reply,
    });
    const cells = new Int32Array(reply);
    await checkReply(cells, "Preview 1 TCP listen");
    check(Atomics.load(cells, 2) > 0, "Preview 1 listen did not bind a port");
  } finally {
    launch.dispose();
  }
}

async function groupRoundTrip(): Promise<void> {
  const { MemoryGroups } = await import("../group/state.js");
  const { GroupOp, PAGE_BYTES } = await import("../group/protocol.js");
  const groups = new MemoryGroups({ maximumPages: 4 });
  const member = groups.admit(1, "conformance", "new");
  let port: MessagePort | undefined;
  try {
    const { request } = member.launch();
    port = request.port;
    port.postMessage({ seq: 1, op: GroupOp.CREATE, args: [PAGE_BYTES, PAGE_BYTES, 0, 0] });
    await checkReply(new Int32Array(request.reply), "memory group create");
  } finally {
    port?.close();
    member.stopped();
  }
}

async function workspaceCoordination(): Promise<void> {
  const NativeChannel = globalThis.BroadcastChannel;
  Reflect.set(
    globalThis,
    "BroadcastChannel",
    class {
      constructor() {
        throw new Error("guest BroadcastChannel used by workspace transport");
      }
    },
  );
  try {
    const { broadcastCoordination } = await import("../vfs/ownership/takeover.js");
    const channel = broadcastCoordination(`waffle-conformance-${crypto.randomUUID()}`);
    check(channel, "missing workspace coordination channel");
    channel.close();
  } finally {
    globalThis.BroadcastChannel = NativeChannel;
  }
}

/** @browserEntry Exercise host transports after the embedding realm installs a guest polyfill. */
export async function hostTransportUsesNativeChannels(): Promise<void> {
  let filesystemTransport: ProcessFilesystem | undefined;
  const runtime = createRuntime({
    workers: { fs: "/fs-worker.js" },
    async processHost(options) {
      const { BrowserProcessBroker } = await import("../browser/process-broker.js");
      filesystemTransport = options.filesystem;
      return new BrowserProcessBroker(options);
    },
  });
  const restore = poisonMessageChannel();
  try {
    await runtime.filesystem.writeFile("/note", "native transport");
    await runtime.processes();
    check(filesystemTransport, "runtime did not start its filesystem transport");
    await filesystemLanes(runtime, filesystemTransport);
    await runtimeView(runtime);
    const { yieldTask } = await import("../browser/yield-task.js");
    await yieldTask();
    await notificationRoundTrip();
    await listenRoundTrip(runtime);
    await groupRoundTrip();
    await workspaceCoordination();
    const display = await runtime.display();
    const grant = display.grant({ surfaces: [], gpu: false });
    grant.connection.port.close();
    await grant.dispose();
    await grant.retired();
  } finally {
    restore();
    await runtime.dispose();
  }
}
