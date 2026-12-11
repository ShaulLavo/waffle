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
 * Parsed files kept across programs, by compiler options, parse target and path, so repeated
 * scans of one tree, as the authority tests run, parse the declaration libraries and unchanged
 * runtime modules once. A file is bound once, under the options of the first program that uses
 * it, so the key includes the options, as the language service's document registry keys its
 * buckets by compilation settings. Only the text check keeps an entry current: a file whose text
 * changed, such as a test overlay, is parsed again and replaces the old entry.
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
  const settings = JSON.stringify(options)
  host.getSourceFile = (fileName, target) => {
    const text = host.readFile(fileName)
    if (text === undefined) return undefined
    const key = `${settings}\0${JSON.stringify(target)}\0${fileName}`
    const parsed = parsedFiles.get(key)
    if (parsed?.text === text) return parsed
    const file = ts.createSourceFile(fileName, text, target)
    parsedFiles.set(key, file)
    return file
  }
  return ts.createProgram({ rootNames: files, options, host })
}
