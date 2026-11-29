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

export const utilityNames = ["cat", "mkdir", "seq", "tail", "head"] as const;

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
  ...checksumNames,
] as const;

const separatelyBuilt: readonly string[] = ["clear", "cut", "tr", "wc", "echo", "date"];

export const coreutilsPackageNames = coreutilsNames.filter(
  (name) => !separatelyBuilt.concat(checksumNames, utilityNames).includes(name),
);

/** Programs that publish an optional function-name sidecar for trap diagnostics. */
export const symbolPrograms: ReadonlySet<string> = new Set(["echo"]);

const pendingCommandCwd: ReadonlySet<string> = new Set(["clear"].concat(checksumNames));

export function verificationOptions(name: string) {
  return pendingCommandCwd.has(name) ? {} : { commandCwd: "shared" as const };
}
