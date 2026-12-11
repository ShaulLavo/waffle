import { resolve } from "node:path"
import ts from "typescript-api"

export const intrinsicModules: Readonly<Record<string, string>> = {
  "proc/intrinsics.ts": "Reexports the manually reviewed initialization-time capture modules.",
  "proc/intrinsics/channels.ts": "Native channel constructors captured before guest execution.",
  "proc/intrinsics/core.ts":
    "Initialization-time core collection, typed-array and atomic captures, before guest execution.",
  "proc/intrinsics/host.ts":
    "Initialization-time shared-buffer, DataView, identity, timer and collection captures, before guest execution.",
}
export function createAuthorityProgram(
  root: string,
  files: readonly string[],
  readFile?: (file: string) => string | undefined,
): ts.Program {
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile)
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"))
  const parsed = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
  if (parsed.errors.length)
    throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0]!.messageText, "\n"))
  const options = {
    ...parsed.options,
    lib: (parsed.options.lib ?? []).concat("lib.webworker.d.ts"),
  }
  return createReadOnlyProgram(
    Array.from(files, (path) => resolve(root, path)),
    options,
    readFile,
  )
}

/**
 * Parsed files kept across programs, by parse target and path. A file is parsed again only when
 * its text changes, so repeated scans of one tree, as the authority tests run, parse the
 * declaration libraries and unchanged runtime modules once. The language service shares parsed
 * files between programs the same way.
 */
const parsedFiles = new Map<string, ts.SourceFile>()

export function createReadOnlyProgram(
  files: readonly string[],
  options: ts.CompilerOptions,
  readFile?: (file: string) => string | undefined,
): ts.Program {
  const host = ts.createCompilerHost(options)
  const read = host.readFile
  host.readFile = (file) => readFile?.(file) ?? read(file)
  host.getSourceFile = (fileName, target, _onError, fresh) => {
    const text = host.readFile(fileName)
    if (text === undefined) return undefined
    const key = `${JSON.stringify(target)}\0${fileName}`
    const parsed = parsedFiles.get(key)
    if (!fresh && parsed?.text === text) return parsed
    const file = ts.createSourceFile(fileName, text, target)
    parsedFiles.set(key, file)
    return file
  }
  return ts.createProgram({ rootNames: files, options, host })
}
