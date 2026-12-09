import { expect, test } from "bun:test";
import {
  installWorkspaceChannelObserver,
  type WorkspaceChannelCounts,
} from "./fixtures/publication-channel-observer";

function observerControl(
  exercise: (channel: BroadcastChannel, state: WorkspaceChannelCounts) => void,
): void {
  const native = globalThis.BroadcastChannel;
  const ports = globalThis.MessageChannel;
  const previous: unknown = Reflect.get(globalThis, "__workspaceChannelCounts");
  class Channel extends EventTarget {
    constructor(readonly name: string) {
      super();
    }
    postMessage(_value: unknown): void {}
    close(): void {}
  }
  Reflect.set(globalThis, "BroadcastChannel", Channel);
  try {
    installWorkspaceChannelObserver();
    const channel = new BroadcastChannel("waffle:resident:observer-control");
    const state = Reflect.get(globalThis, "__workspaceChannelCounts") as
      | WorkspaceChannelCounts
      | undefined;
    if (!state) throw new Error("missing observer");
    exercise(channel, state);
    channel.close();
  } finally {
    globalThis.BroadcastChannel = native;
    globalThis.MessageChannel = ports;
    Reflect.set(globalThis, "__workspaceChannelCounts", previous);
  }
}
function deliver(channel: BroadcastChannel, value: unknown): void {
  channel.dispatchEvent(new MessageEvent("message", { data: value }));
}

test("workspace barrier withholds both terminal deliveries for the original client and request", () => {
  observerControl((channel, state) => {
    const received: unknown[] = [];
    channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => received.push(data));
    const identity = { client: "original-client", id: "original-request" };
    channel.postMessage({ kind: "request", ...identity, operation: "workspace" });
    state.hold = "workspace";
    const reply = { kind: "reply", ...identity, value: null };
    deliver(channel, reply);
    const terminal = { kind: "reconcileReply", ...identity, state: "terminal", value: null };
    deliver(channel, terminal);
    expect(received).toEqual([]);
    expect(state.pending).toBe(1);
    expect(state.held).toBe(2);
    state.release();
    expect(received).toEqual([reply, terminal]);
    expect(state.pending).toBe(0);
    expect(state.held).toBe(0);
    channel.close();
    expect(state.closedPending).toBe(0);
  });
});

test("terminal reconciliation accounts for a lost ordinary reply before channel close", () => {
  observerControl((channel, state) => {
    const identity = { client: "original-client", id: "original-request" };
    channel.postMessage({ kind: "request", ...identity, operation: "workspaceAdopt" });
    deliver(channel, { kind: "reconcileReply", ...identity, state: "pending" });
    expect(state.pending).toBe(1);
    deliver(channel, { kind: "reconcileReply", ...identity, state: "unknown" });
    expect(state.pending).toBe(1);
    deliver(channel, { kind: "reconcileReply", ...identity, state: "terminal", errno: 11 });
    expect(state.pending).toBe(0);
    deliver(channel, { kind: "reply", ...identity, errno: 11 });
    expect(state.pending).toBe(0);
    channel.close();
    expect(state.closedPending).toBe(0);
  });
});

test("same request id from another client cannot settle the observed original request", () => {
  observerControl((channel, state) => {
    const identity = { client: "original-client", id: "original-request" };
    channel.postMessage({ kind: "request", ...identity, operation: "workspace" });
    deliver(channel, { kind: "reply", ...identity, client: "other-client", value: null });
    expect(state.pending).toBe(1);
    deliver(channel, {
      kind: "reconcileReply",
      ...identity,
      client: "other-client",
      state: "terminal",
      value: null,
    });
    expect(state.pending).toBe(1);
    deliver(channel, { kind: "reply", ...identity, value: null });
    expect(state.pending).toBe(0);
  });
});

test("a held connect reaches its port only once released, and counts once", async () => {
  const native = globalThis.BroadcastChannel;
  const ports = globalThis.MessageChannel;
  const previous: unknown = Reflect.get(globalThis, "__workspaceChannelCounts");
  installWorkspaceChannelObserver();
  const state = Reflect.get(globalThis, "__workspaceChannelCounts") as WorkspaceChannelCounts;
  const channel = new MessageChannel();
  try {
    const received: unknown[] = [];
    channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => received.push(data);
    state.hold = "connect";
    channel.port2.postMessage({ connect: 1 });
    for (let turn = 0; state.connectReceived === 0 && turn < 400; turn++) await Bun.sleep(5);
    // The hold stops the event before the port's own handler sees it.
    expect(received).toEqual([]);
    // The hold was spent on this connect.
    expect(state).toMatchObject({
      hold: "",
      connectHeld: 1,
      connectReceived: 1,
      connectDelivered: 0,
    });
    state.releaseConnect();
    expect(received).toEqual([{ connect: 1 }]);
    expect(state).toMatchObject({ connectHeld: 0, connectReceived: 1, connectDelivered: 1 });
  } finally {
    channel.port1.close();
    channel.port2.close();
    globalThis.BroadcastChannel = native;
    globalThis.MessageChannel = ports;
    Reflect.set(globalThis, "__workspaceChannelCounts", previous);
  }
});
