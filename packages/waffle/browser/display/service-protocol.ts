import type { GraphicsOpen } from "./protocol.js";

/** `type` discriminator of every message between the page owner and the GPU service Worker. */
export const ServiceMessageType = {
  bootstrap: "bootstrap",
  open: "open",
  close: "close",
  revoke: "revoke",
  tick: "tick",
  surfaceRegister: "surface-register",
  surfaceDispose: "surface-dispose",
  retirementFailed: "retirement-failed",
  retired: "retired",
  closed: "closed",
} as const;
type MessageType = typeof ServiceMessageType;

export interface ServiceSurface {
  readonly id: number;
  readonly canvas?: OffscreenCanvas;
}
export type GpuServiceRequest =
  | {
      readonly type: MessageType["open"];
      readonly grant: number;
      readonly open: GraphicsOpen;
      readonly surfaces: readonly ServiceSurface[];
    }
  | { readonly type: MessageType["close"]; readonly grant: number; readonly id: number }
  | { readonly type: MessageType["revoke"]; readonly grant: number }
  | { readonly type: MessageType["tick"] }
  | { readonly type: MessageType["surfaceRegister"]; readonly id: number }
  | { readonly type: MessageType["surfaceDispose"]; readonly id: number };
export type GpuServiceReply =
  | { readonly type: MessageType["retirementFailed"]; readonly grant: number }
  | { readonly type: MessageType["retired"]; readonly grant: number }
  | { readonly type: MessageType["closed"]; readonly grant: number; readonly id: number };

export interface ServiceBootstrap {
  readonly type: MessageType["bootstrap"];
  readonly readers: SharedArrayBuffer;
  readonly incarnation: number;
}
