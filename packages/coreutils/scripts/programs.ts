import {
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "../../../tools/program-build-tools.ts";

export const checksumNames = [
  "b2sum",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
  "sum",
] as const;

export type ChecksumName = (typeof checksumNames)[number];

export const utilityNames = ["cat", "mkdir", "seq", "tail", "head", "dd"] as const;

export type UtilityName = (typeof utilityNames)[number];

export const coreutilsNames = [
  "env",
  "clear",
  "cat",
  "cut",
  "tr",
  "head",
  "nl",
  "which",
  "ls",
  "mkdir",
  "seq",
  "sort",
  "tail",
  "uniq",
  "wc",
  "touch",
  "rm",
  "cp",
  "mv",
  "echo",
  "date",
  "dd",
  ...checksumNames,
] as const;

const separatelyBuilt: readonly string[] = ["clear", "cut", "tr", "wc", "echo", "date"];

export const coreutilsPackageNames = coreutilsNames.filter(
  (name) => !separatelyBuilt.concat(checksumNames, utilityNames).includes(name),
);

/** Programs that publish an optional function-name sidecar for trap diagnostics. */
export const symbolPrograms: ReadonlySet<string> = new Set(["echo"]);

/** Programs that start threads link the threads sysroot: dd reports progress from a worker. */
const threadedPrograms: ReadonlySet<string> = new Set(["dd"]);

export function programTarget(name: string): WasiTarget {
  return threadedPrograms.has(name) ? WASI_THREADS_TARGET : wasiTarget;
}

export function verificationOptions(name?: string) {
  const shared = { commandCwd: "shared" as const };
  if (name === undefined || !threadedPrograms.has(name)) return shared;
  return { ...shared, target: programTarget(name) };
}
