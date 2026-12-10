// Live runtime import namespaces: which module really binds each `runtime_proc` and `runtime_shm`
// import in a booted Worker.
import type { FileSystem } from "../../core/filesystem.ts";
import { Wasi } from "../../core/wasi.ts";
import {
  attributeProcBindings,
  linkedNames,
  runtimeImportHandlers,
  workerProcSnapshot,
} from "../owners/runtime-imports.ts";
import { checkStopped } from "./harness.ts";

export async function runtimeImportProbes(): Promise<void> {
  checkStopped();
  const documented = ["signal", "signal_mask", "fd_kind", "spawn"];
  const standalone = await workerProcSnapshot(false, documented);
  checkStopped();
  const managed = await workerProcSnapshot(true, documented);
  checkStopped();
  const liveSites = attributeProcBindings(managed, standalone.afterLinked, documented);
  const hasSite = (sites: readonly { name: string; at: string }[], name: string, at: string) =>
    sites.some((site) => site.name === name && site.at === at);
  if (
    !hasSite(liveSites, "signal", "browser/worker.ts") ||
    hasSite(liveSites, "signal", "proc/abi.ts") ||
    !hasSite(liveSites, "signal_mask", "browser/worker.ts") ||
    hasSite(liveSites, "signal_mask", "proc/abi.ts") ||
    !hasSite(liveSites, "fd_kind", "browser/worker.ts") ||
    !hasSite(liveSites, "fd_kind", "proc/abi.ts") ||
    !hasSite(liveSites, "spawn", "proc/abi.ts")
  )
    throw new Error(
      "runtime_proc bootstrap snapshot did not attribute live signal/fd_kind/spawn bindings",
    );
  console.log("PASS quality probe: live runtime_proc managed replacement attribution");

  const missingStandaloneMask = new Set(standalone.afterLinked);
  missingStandaloneMask.delete("signal_mask");
  const missingStandaloneSites = attributeProcBindings(managed, missingStandaloneMask, documented);
  if (hasSite(missingStandaloneSites, "signal_mask", "browser/worker.ts"))
    throw new Error(
      "runtime_proc credited browser/worker.ts when standalone signal_mask was missing",
    );
  console.log("PASS quality probe: missing standalone runtime_proc.signal_mask rejected");

  const skippedFdKindAfter = new Map(managed.afterBindings);
  skippedFdKindAfter.set("fd_kind", managed.beforeBindings.get("fd_kind"));
  const skippedFdKindSites = attributeProcBindings(
    { ...managed, afterBindings: skippedFdKindAfter },
    standalone.afterLinked,
    documented,
  );
  if (hasSite(skippedFdKindSites, "fd_kind", "proc/abi.ts"))
    throw new Error("runtime_proc credited proc/abi.ts when fd_kind binding was not replaced");
  console.log("PASS quality probe: skipped runtime_proc.fd_kind managed replacement rejected");

  const skippedSpawnLinked = new Set(managed.afterLinked);
  skippedSpawnLinked.delete("spawn");
  const skippedSpawnSites = attributeProcBindings(
    { ...managed, afterLinked: skippedSpawnLinked },
    standalone.afterLinked,
    documented,
  );
  if (skippedSpawnSites.some((site) => site.name === "spawn"))
    throw new Error("runtime_proc credited a handler when managed spawn was not linked");
  console.log("PASS quality probe: skipped runtime_proc.spawn managed binding rejected");

  const emptyShmWasi = new Wasi({
    args: [],
    env: {},
    fs: { preopen: () => 0, retain: () => {} } as unknown as FileSystem,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    namespaces: { runtime_shm: {} },
  });
  if (linkedNames(emptyShmWasi, "runtime_shm", ["parallelism"]).length !== 0)
    throw new Error("runtime_shm linked parallelism against an empty guest-facing namespace");
  console.log("PASS quality probe: empty runtime_shm guest namespace rejected");

  const nonCallableShmWasi = new Wasi({
    args: [],
    env: {},
    fs: { preopen: () => 0, retain: () => {} } as unknown as FileSystem,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    namespaces: { runtime_shm: { parallelism: 0 as unknown as WebAssembly.ImportValue } },
  });
  if (linkedNames(nonCallableShmWasi, "runtime_shm", ["parallelism"]).length !== 0)
    throw new Error("runtime_shm accepted non-callable parallelism: 0 as a function import");
  console.log("PASS quality probe: non-callable runtime_shm value rejected at instantiation");

  checkStopped();
  const liveShm = await runtimeImportHandlers(
    "runtime_shm",
    ["group/member.ts"],
    ["imports"],
    ["parallelism"],
  );
  if (!hasSite(liveShm, "parallelism", "group/member.ts"))
    throw new Error("runtime_shm Worker/Wasi probe did not link parallelism");
  console.log("PASS quality probe: live runtime_shm Worker/Wasi namespace linking");
}
