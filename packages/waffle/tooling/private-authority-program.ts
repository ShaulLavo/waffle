import { resolve } from "node:path";
import ts from "typescript-api";

export const intrinsicModules: Readonly<Record<string, string>> = {
  "proc/intrinsics.ts": "Reexports the manually reviewed initialization-time capture modules.",
  "proc/intrinsics/channels.ts": "Native channel constructors captured before guest execution.",
  "proc/intrinsics/core.ts":
    "Initialization-time core collection, typed-array and atomic captures, before guest execution.",
  "proc/intrinsics/host.ts":
    "Initialization-time shared-buffer, DataView, identity, timer and collection captures, before guest execution.",
};
export function createAuthorityProgram(
  root: string,
  files: readonly string[],
  readFile?: (file: string) => string | undefined,
): ts.Program {
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  if (parsed.errors.length)
    throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0]!.messageText, "\n"));
  const options = {
    ...parsed.options,
    lib: (parsed.options.lib ?? []).concat("lib.webworker.d.ts"),
  };
  return createReadOnlyProgram(
    Array.from(files, (path) => resolve(root, path)),
    options,
    readFile,
  );
}

export function createReadOnlyProgram(
  files: readonly string[],
  options: ts.CompilerOptions,
  readFile?: (file: string) => string | undefined,
): ts.Program {
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (file) => readFile?.(file) ?? read(file);
  return ts.createProgram({ rootNames: files, options, host });
}
