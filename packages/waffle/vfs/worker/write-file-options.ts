import { FilesystemError } from "../../core/filesystem.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import {
  DurableWriteError,
  type DurableWriteReceipt,
  type WriteFileOptions,
} from "../runtime-bridge.js";
import type { FileIdentity } from "../types.js";
import type { VfsWorkerHostClient } from "./host-client.js";
import type { FileMatchResult } from "./protocol.js";
import { absolutePath, parentDirOf } from "./shared-fs-helpers.js";

const textEncoder = new TextEncoder();

interface ParsedWriteFileOptions {
  readonly durable: boolean;
  readonly exclusive: boolean;
  readonly mode: number | undefined;
  readonly ifContent: Uint8Array | undefined;
}

function parseWriteFileOptions(options: unknown): ParsedWriteFileOptions {
  if (options === undefined) {
    return { durable: false, exclusive: false, mode: undefined, ifContent: undefined };
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("writeFile options must be an object");
  }
  const opts = options as WriteFileOptions;
  const rawIfContent = opts.ifContent;
  const rawExclusive = opts.exclusive;
  const rawMode = opts.mode;
  const rawDurable = opts.durable;
  if (rawIfContent !== undefined && !(rawIfContent instanceof Uint8Array)) {
    throw new TypeError("writeFile ifContent must be a Uint8Array");
  }
  if (rawIfContent !== undefined && rawExclusive === true) {
    throw new TypeError("writeFile ifContent cannot be combined with exclusive");
  }
  if (rawIfContent !== undefined && rawMode !== undefined) {
    throw new TypeError("writeFile ifContent cannot be combined with mode");
  }
  validateWriteFileMode(rawMode);
  return {
    durable: rawDurable === true,
    exclusive: rawExclusive === true,
    mode: rawMode,
    ifContent: rawIfContent !== undefined ? new Uint8Array(rawIfContent) : undefined,
  };
}

function validateWriteFileMode(mode: unknown): void {
  if (mode === undefined) return;
  if (typeof mode !== "number") {
    throw new TypeError(
      `writeFile mode must be an integer between 0 and 0o777, got ${typeof mode}`,
    );
  }
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    throw new RangeError(`writeFile mode must be an integer between 0 and 0o777, got ${mode}`);
  }
}

function validateChmodMode(mode: number): void {
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new RangeError(`chmod mode must be an integer between 0 and 0o7777, got ${mode}`);
  }
}

async function writeParsedFileOnHost(
  host: VfsWorkerHostClient,
  path: string,
  content: Uint8Array | string,
  parsed: ParsedWriteFileOptions,
): Promise<boolean> {
  const norm = absolutePath(path);
  const parent = parentDirOf(norm);
  if (parsed.ifContent === undefined && parent !== "/") {
    await host.mkdir(parent, { recursive: true, mode: 0o755 });
  }
  const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
  try {
    const result = await host.writeFile(norm, bytes, {
      durable: parsed.durable,
      exclusive: parsed.exclusive,
      ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
      ...(parsed.ifContent !== undefined ? { ifContent: parsed.ifContent } : {}),
    });
    return result.durable;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) {
      throw new FilesystemError(20, `File exists: ${norm}`);
    }
    throw err;
  }
}

export async function matchFileContentOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  expected: Uint8Array,
  ifIdentities?: readonly FileIdentity[],
): Promise<FileMatchResult> {
  if (!(expected instanceof Uint8Array)) {
    throw new TypeError("matchFileContent expected must be a Uint8Array");
  }
  const copy = new Uint8Array(expected);
  const identities = ifIdentities !== undefined ? Array.from(ifIdentities) : undefined;
  await readyPromise;
  return host.matchFileContent(absolutePath(path), copy, identities);
}

export async function replaceFileIfMatchesOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  bytes: Uint8Array,
  ifContent: Uint8Array,
  ifIdentity?: FileIdentity,
): Promise<FileIdentity | undefined> {
  if (!(bytes instanceof Uint8Array) || !(ifContent instanceof Uint8Array)) {
    throw new TypeError("replaceFileIfMatches requires Uint8Array payloads");
  }
  const payloadCopy = new Uint8Array(bytes);
  const expectedCopy = new Uint8Array(ifContent);
  await readyPromise;
  try {
    const result = await host.writeFile(absolutePath(path), payloadCopy, {
      ifContent: expectedCopy,
      ...(ifIdentity !== undefined ? { ifIdentity } : {}),
    });
    return result.file;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EAGAIN) return undefined;
    throw err;
  }
}

export async function chmodOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  mode: number,
): Promise<void> {
  validateChmodMode(mode);
  await readyPromise;
  await host.chmod(absolutePath(path), mode);
}

export async function writeFileOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  content: Uint8Array | string,
  options?: WriteFileOptions,
): Promise<boolean> {
  const parsed = parseWriteFileOptions(options);
  await readyPromise;
  return writeParsedFileOnHost(host, path, content, parsed);
}

export async function writeFileDurableOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  content: Uint8Array | string,
  options?: WriteFileOptions,
): Promise<DurableWriteReceipt> {
  const norm = absolutePath(path);
  let durable: boolean;
  try {
    const parsed = parseWriteFileOptions(options);
    await readyPromise;
    durable = await writeParsedFileOnHost(host, norm, content, { ...parsed, durable: true });
  } catch (err) {
    throw new DurableWriteError(norm, err instanceof Error ? err.message : String(err), {
      cause: err,
    });
  }
  if (!durable) {
    throw new DurableWriteError(norm, "The write committed without a durable receipt");
  }
  return { path: norm, durable: true };
}
