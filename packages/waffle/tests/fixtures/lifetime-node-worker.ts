import { parentPort } from "node:worker_threads";
import { holdLifetimeArm, type LifetimeArm } from "../../core/lifetime.js";
import { holdMemberLifetime } from "../../group/member.js";
import type { MemoryGroupMemberRequest } from "../../group/protocol.js";

/** What the page sends: a lifetime arm to hold, a group member request, or a liveness probe. */
export type LifetimeNodeRequest =
  | { readonly arm: LifetimeArm }
  | { readonly member: MemoryGroupMemberRequest }
  | { readonly ping: true };

// Holds its lifetime locks as a guest Worker does, then keeps running until it is terminated.
setInterval(() => {}, 1000);
parentPort!.on("message", (request: LifetimeNodeRequest) => {
  if ("ping" in request) {
    parentPort!.postMessage({ pong: true });
    return;
  }
  if ("arm" in request) {
    void holdLifetimeArm(request.arm, () => false).then((client) =>
      parentPort!.postMessage({ client }),
    );
    return;
  }
  void holdMemberLifetime(request.member).then(() => parentPort!.postMessage({ held: true }));
});
