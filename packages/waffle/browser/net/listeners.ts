import type { ProcessLifecycle } from "../../proc/types.js";
import type {
  ConnectionSink,
  PreviewConnection,
  PreviewRequestOptions,
  PreviewSink,
} from "./helper.js";
import type { PreviewRequest } from "./http1.js";
import type { PeerAddr } from "./protocol.js";

export type RuntimeNetworkProcessOwner = Pick<
  ProcessLifecycle,
  "pid" | "job" | "cgroup" | "registerRevocation"
>;

export type RuntimeNetworkListenerOwner =
  | { readonly kind: "manual" }
  | {
      readonly kind: "process";
      readonly pid: number;
      readonly job: number;
      /** The owner's process-tree label, when it has one. */
      readonly cgroup?: string;
    };

/** Identifies one binding, including when its runtime, process and port are reused. */
export interface RuntimeNetworkListenerHandle {
  readonly runtimeId: string;
  readonly port: number;
  readonly generation: number;
}

export interface RuntimeNetworkListener {
  readonly route: RuntimeNetworkListenerHandle;
  readonly owner: RuntimeNetworkListenerOwner;
  readonly address: string;
  readonly family: PeerAddr["family"];
}

/** Owner-side route to exactly one binding. Stale routes return false or null. */
export interface RuntimeNetworkListenerRoute {
  request(req: PreviewRequest, sink: PreviewSink, options?: PreviewRequestOptions): boolean;
  connect(sink: ConnectionSink): PreviewConnection | null;
}
