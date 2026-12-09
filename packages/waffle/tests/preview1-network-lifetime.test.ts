import { expect, spyOn, test } from "bun:test";
import type { NetRequest } from "../browser/net/protocol.js";
import { createPreview1Network } from "../browser/preview1-network.js";
import {
  createRuntimeNetwork,
  type RuntimeNetwork,
  type RuntimeNetworkHelper,
} from "../browser/net/runtime.js";
import { replaceNativeProperty } from "./fixtures/native-property.js";

function observeReceiver() {
  const prototype = MessageChannel.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "port1");
  if (!descriptor?.get) throw new Error("Missing native port getter");
  const get = descriptor.get;
  let receiver: MessagePort | undefined;
  const restore = replaceNativeProperty(prototype, "port1", {
    ...descriptor,
    get(this: MessageChannel) {
      const port: MessagePort = get.call(this);
      receiver = port;
      return port;
    },
  });
  return {
    get port() {
      return receiver;
    },
    restore,
  };
}

// A port task can already have selected its callback when the launch closes the port.
test("a queued relay socket request cannot enter a disposed Preview 1 helper", async () => {
  let ownerFailure: Error | undefined;
  const owner = await createRuntimeNetwork(() => {
    if (ownerFailure) throw ownerFailure;
  });
  let helper: RuntimeNetworkHelper | undefined;
  let launch: Awaited<ReturnType<typeof createPreview1Network>>;
  const network = {
    ...owner.network,
    createHelper(options: Parameters<RuntimeNetwork["createHelper"]>[0]) {
      helper = owner.network.createHelper(options);
      return helper;
    },
  };
  const receiver = observeReceiver();
  try {
    launch = await createPreview1Network(
      { network: async () => network },
      { sockets: [{ fd: 3, socket: { connect: { host: "echo.waffle.test", port: 9000 } } }] },
    );
    const port = receiver.port;
    if (!launch || !port || !helper) throw new Error("Missing real network launch");
    const launchHelper = helper;
    const callback = port.onmessage;
    if (!callback) throw new Error("Missing launch request dispatcher");
    const reply = new SharedArrayBuffer(12);
    const cells = new Int32Array(reply);
    cells.fill(-1);
    callback.call(
      port,
      new MessageEvent("message", {
        data: { type: "tcp-listen", id: 1, host: "localhost", port: 0, reply },
      }),
    );
    expect(Atomics.load(cells, 0)).toBe(1);
    expect(Atomics.load(cells, 1)).toBe(0);
    expect(Atomics.load(cells, 2)).toBeGreaterThan(0);
    ownerFailure = new Error("active helper owner failure");
    expect(() =>
      callback.call(port, new MessageEvent("message", { data: { type: "close", id: 1 } })),
    ).toThrow(ownerFailure);
    ownerFailure = undefined;
    launch.dispose();
    const late = new MessageEvent<NetRequest>("message", { data: { type: "close", id: 1 } });
    expect(() => callback.call(port, late)).not.toThrow();
    expect(() => launchHelper.handle(late.data)).toThrow("Network helper is disposed");
    launch.dispose();
  } finally {
    ownerFailure = undefined;
    receiver.restore();
    launch?.dispose();
    await owner.dispose();
  }
});

// The process broker closes the port's peer only once the guest can no longer be entangling the
// port it was handed, so revocation may stop serving but must leave the port to dispose().
test("revocation stops a Preview 1 launch serving requests; only dispose closes its port", async () => {
  const revocations: (() => void)[] = [];
  let handled = 0;
  let helperDisposed = 0;
  const receiver = observeReceiver();
  let launch: Awaited<ReturnType<typeof createPreview1Network>>;
  try {
    launch = await createPreview1Network(
      {
        network: async () => ({
          createHelper(options: Parameters<RuntimeNetwork["createHelper"]>[0]) {
            options.owner?.registerRevocation(() => {});
            return {
              handle() {
                handled++;
              },
              dispose() {
                helperDisposed++;
              },
            } as unknown as RuntimeNetworkHelper;
          },
        }),
      },
      {
        sockets: [{ fd: 3, socket: { connect: { host: "echo.waffle.test", port: 9000 } } }],
        owner: {
          pid: 1,
          job: 1,
          registerRevocation(hook) {
            revocations.push(hook);
            return () => {};
          },
        },
      },
    );
    const port = receiver.port;
    const callback = port?.onmessage;
    if (!launch || !port || !callback) throw new Error("Missing network launch");
    const close = spyOn(port, "close");
    const request = new MessageEvent<NetRequest>("message", { data: { type: "close", id: 1 } });
    callback.call(port, request);
    expect(handled).toBe(1);
    for (const hook of revocations) hook();
    callback.call(port, request);
    expect(handled).toBe(1);
    expect(close).not.toHaveBeenCalled();
    launch.dispose();
    expect(close).toHaveBeenCalledTimes(1);
    expect(helperDisposed).toBe(1);
  } finally {
    receiver.restore();
    launch?.dispose();
  }
});
