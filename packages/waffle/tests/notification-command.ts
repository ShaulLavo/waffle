import { record } from "../testing/page-runner/protocol.js";

export const notificationSources = {
  "/notification.js": "notification-command.ts",
  "/mixed.js": "notification-mixed-cases.ts",
  "/lifetime.js": "notification-lifetime-cases.ts",
  "/guest.js": "fixtures/notification-mixed-worker.ts",
  "/runtime.js": "fixtures/notification-runtime-worker.ts",
  "/stalled.js": "fixtures/notification-stalled-worker.ts",
  "/reject.js": "fixtures/notification-reject-worker.ts",
  "/helper.js": "../browser/notification-worker.ts",
  "/vfs-test-fs-worker.ts": "vfs-test-fs-worker.ts",
  "/vfs-kernel.js": "../browser/fs-worker.ts",
  "/process-owner-worker.js": "../browser/process-owner-worker.ts",
};

export async function notificationCommand() {
  const mixedPath = "/mixed.js",
    lifetimePath = "/lifetime.js";
  const mixed: typeof import("./notification-mixed-cases.js") = await import(mixedPath);
  const lifetime: typeof import("./notification-lifetime-cases.js") = await import(lifetimePath);
  const url = (path: string) => new URL(path, location.href).href;
  let scenario = "mixed";
  try {
    const mixedResult = await mixed.mixedNotificationCases(url("/guest.js"), url("/helper.js"));
    scenario = "terminated";
    const terminated = await lifetime.brokerNotificationCase(
      url("/runtime.js"),
      url("/helper.js"),
      false,
    );
    scenario = "revoked";
    const revoked = await lifetime.brokerNotificationCase(
      url("/runtime.js"),
      url("/helper.js"),
      true,
    );
    scenario = "startupCancel";
    const startupCancel = await lifetime.bootstrapNotificationCase(
      url("/runtime.js"),
      url("/stalled.js"),
      "arm",
    );
    scenario = "releaseFailure";
    const releaseFailure = await lifetime.scopeDisposalFailureCase(url("/stalled.js"), false);
    scenario = "sendFailure";
    const sendFailure = await lifetime.scopeDisposalFailureCase(url("/stalled.js"), true);
    scenario = "relayStopFailure";
    const relayStopFailure = await lifetime.brokerNotificationCase(
      url("/runtime.js"),
      url("/helper.js"),
      false,
      true,
    );
    scenario = "relayArmFailure";
    const relayArmFailure = await lifetime.bootstrapNotificationCase(
      url("/runtime.js"),
      url("/reject.js"),
      "relay",
    );
    scenario = "startupReject";
    const startupReject = await lifetime.bootstrapNotificationCase(
      url("/runtime.js"),
      url("/helper.js"),
      "reject",
    );
    return {
      mixed: mixedResult,
      terminated,
      revoked,
      startupCancel,
      releaseFailure,
      sendFailure,
      relayStopFailure,
      relayArmFailure,
      startupReject,
    };
  } catch (cause) {
    throw new Error(`Notification scenario ${scenario} failed`, { cause });
  }
}

const scenarioNames = [
  "mixed",
  "terminated",
  "revoked",
  "startupCancel",
  "releaseFailure",
  "sendFailure",
  "relayStopFailure",
  "relayArmFailure",
  "startupReject",
];
export function checkNotificationResult(result: unknown): void {
  if (!record(result) || JSON.stringify(Object.keys(result)) !== JSON.stringify(scenarioNames))
    throw new Error("Notification command requires all nine original scenarios in order");
  checkMixed(result.mixed);
  checkBroker(result.terminated, false, false);
  checkBroker(result.revoked, true, false);
  checkBootstrap(result.startupCancel, "arm", 0);
  checkDisposal(result.releaseFailure, false);
  checkDisposal(result.sendFailure, true);
  checkBroker(result.relayStopFailure, false, true);
  checkBootstrap(result.relayArmFailure, "relay", 1);
  checkBootstrap(result.startupReject, "reject", 0);
}
function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function sample(
  value: unknown,
): value is { sequence: number; filesystem: number; network: number; process: number } {
  return (
    record(value) &&
    ["sequence", "filesystem", "network", "process"].every((key) => counter(value[key]))
  );
}
function checkMixed(value: unknown): void {
  if (!record(value) || value.done !== true)
    throw new Error("Incomplete mixed notification result");
  if (
    !record(value.idle) ||
    value.idle.done !== true ||
    !Array.isArray(value.idle.reports) ||
    value.idle.reports.length !== 0 ||
    value.idle.turns !== 0
  )
    throw new Error("Incomplete isolated idle notification result");
  checkSources(value.sources);
}
function checkSources(value: unknown): void {
  if (
    !record(value) ||
    value.done !== true ||
    !Array.isArray(value.reports) ||
    value.reports.length !== 8 ||
    !counter(value.turns) ||
    value.turns >= 8
  )
    throw new Error("Incomplete mixed notification result");
  const stages = [
    "fs-create",
    "fs-create-parked",
    "fs-update",
    "fs-update-parked",
    "network",
    "network-parked",
    "process",
    "process-parked",
  ];
  value.reports.forEach((report: unknown, index: number) => checkReport(report, stages[index]));
}
function checkReport(value: unknown, stage: string | undefined): void {
  if (
    !stage ||
    !record(value) ||
    value.stage !== stage ||
    !sample(value.before) ||
    !sample(value.after)
  )
    throw new Error(`Incomplete mixed notification report ${stage}`);
  let source: "filesystem" | "network" | "process" = "process";
  if (stage.startsWith("fs-")) source = "filesystem";
  else if (stage.startsWith("network")) source = "network";
  if (
    value.before[source] === value.after[source] ||
    (!stage.endsWith("-parked") &&
      source !== "filesystem" &&
      value.before.filesystem !== value.after.filesystem) ||
    (stage.endsWith("-parked") && (!counter(value.turns) || value.turns < 1 || value.turns >= 8))
  )
    throw new Error(`Wrong mixed notification publication ${stage}`);
}
function checkBroker(value: unknown, revoke: boolean, relayFailure: boolean): void {
  if (
    !record(value) ||
    value.revoke !== revoke ||
    value.externalClosed !== 1 ||
    value.guestCleanups !== 0 ||
    value.hostCleanups !== 1 ||
    value.joined !== true ||
    value.relayFailure !== relayFailure ||
    !Array.isArray(value.terminationOrder)
  )
    throw new Error("Incomplete broker notification result");
  const order: unknown[] = value.terminationOrder;
  if (
    order.length !== 2 ||
    !order.every(termination) ||
    new Set(order.map((event) => event.id)).size !== 2
  )
    throw new Error("Incomplete notification Worker termination order");
  if (
    order[0]?.worker !== "helper" ||
    order[1]?.worker !== "guest" ||
    order.some((event) => event.requests !== 1 || !event.fenced)
  )
    throw new Error("Wrong notification Worker termination order");
}
function termination(
  value: unknown,
): value is { id: number; worker: string; requests: number; fenced: boolean } {
  return (
    record(value) &&
    counter(value.id) &&
    counter(value.requests) &&
    typeof value.worker === "string" &&
    ["helper", "guest"].includes(value.worker) &&
    typeof value.fenced === "boolean"
  );
}
function checkBootstrap(value: unknown, mode: string, relayReply: number): void {
  if (
    !record(value) ||
    value.mode !== mode ||
    value.entries !== 0 ||
    value.cleanups !== 1 ||
    value.relayReply !== relayReply
  )
    throw new Error(`Incomplete notification bootstrap ${mode}`);
}
function checkDisposal(value: unknown, detachPort: boolean): void {
  if (
    !record(value) ||
    value.detachPort !== detachPort ||
    value.releases !== 1 ||
    value.closed !== true ||
    value.pendingArmRejected !== true
  )
    throw new Error("Incomplete notification scope disposal");
}
