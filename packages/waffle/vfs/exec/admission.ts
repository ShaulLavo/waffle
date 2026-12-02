import { encodeBytePath, joinPathComponents, parseBytePath } from "../bytes.js";
import { Sha256Hasher } from "../diskfs/crc32.js";
import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { readFromRevision } from "../ofd.js";
import {
  createReadOnlyResourceRoot,
  type ReadOnlyResourceRoot,
  type VfsRootedFilesystem,
} from "../rooted.js";
import {
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type CapturedImageLease,
  type ContentRoot,
  type ContentVersion,
  type FileIdentity,
  type FilesystemDriver,
  type InodeVersion,
  type MetadataVersion,
  type NamespaceVersion,
} from "../types.js";
import { isWasmBinaryHeader, validateWasmBinaryAndProfile } from "./wasm-validate.js";

const MAX_SHEBANG_BYTES = 256;
const MAX_SHEBANG_DEPTH = 4;
const DEFAULT_MAX_EXECUTABLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_COMPILE_CACHE_ENTRIES = 64;
const DEFAULT_DIGEST_CACHE_ENTRIES = 512;

const utf8Decoder = new TextDecoder();

/** Compile profile key separating Wasm ABI, interruption, Wafflify, memory ceiling, and features (Spec §11.2). */
export interface ExecutableProfile {
  readonly abi: string;
  readonly interruptible: boolean;
  readonly wafflifyProfile: string;
  readonly features?: readonly string[];
  /** Maximum permitted Wasm linear memory pages (defaults to 4096 = 256 MiB Safari guard). */
  readonly maxMemoryPages?: number;
  /** Optional explicit allowlist of Wasm import module names (defaults to `[abi, "env", "waffle"]`). */
  readonly allowedImportModules?: readonly string[];
}

export const DEFAULT_EXECUTABLE_PROFILE: ExecutableProfile = {
  abi: "wasi_snapshot_preview1",
  interruptible: false,
  wafflifyProfile: "standard",
  features: [],
};

/** Retained executable image lease pinned against a single immutable VFS revision (Spec §11.2). */
export interface ExecutableLease {
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
  readonly metadataVersion: MetadataVersion;
  readonly namespaceGeneration: NamespaceVersion;
  readonly resolvedPath: Uint8Array;
  readonly imageLease: CapturedImageLease;
  readonly digest: string;
  readonly size: bigint;
  readonly resourceRoot?: ReadOnlyResourceRoot;
  readRange(offset: bigint, length: number): Promise<Uint8Array>;
  readAll(): Promise<Uint8Array>;
  release(): Promise<void>;
}

/** Pinned script lease preserved across `#!` shebang resolution (zero TOCTOU for interpreter). */
export interface ScriptLease {
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
  readonly metadataVersion: MetadataVersion;
  readonly resolvedPath: Uint8Array;
  readonly imageLease: CapturedImageLease;
  readonly size: bigint;
  readRange(offset: bigint, length: number): Promise<Uint8Array>;
  readAll(): Promise<Uint8Array>;
}

/** Result of ordinary VFS executable admission + Wasm compilation (Spec §11.2). */
export interface AdmittedExecutable {
  readonly lease: ExecutableLease;
  /** Pinned `#!` script lease when admitted via shebang (released together with `release()`). */
  readonly scriptLease?: ScriptLease;
  /** File identity of the originally requested target (script for `#!`, Wasm binary otherwise). */
  readonly requestedFileIdentity: FileIdentity;
  /** Content version of the originally requested target (script for `#!`, Wasm binary otherwise). */
  readonly requestedContentVersion: ContentVersion;
  readonly module: WebAssembly.Module;
  readonly argv: readonly string[];
  readonly profileKey: string;
  readonly compileCacheHit: boolean;
  readonly digestCacheHit: boolean;
  readonly metadataOnlyHit: boolean;
  release(): Promise<void>;
}

export interface AdmitExecutableOptions {
  readonly argv?: readonly string[];
  readonly profile?: ExecutableProfile;
  /** Optional generation-relative resource directory pinned read-only (`waffle:resources`, §11.3). */
  readonly resourceRootPath?: BytePath;
  /**
   * Optional path of the executable relative to `resourceRootPath` so both executable and
   * `waffle:resources` derive atomically from ONE pinned generation directory inode.
   */
  readonly executableRelativePath?: BytePath;
  /** Optional validator invoked on a defensive copy of pinned Wasm bytes before compilation. */
  readonly validateWasm?: (bytes: Uint8Array, lease: CapturedImageLease) => void | Promise<void>;
  readonly maxExecutableBytes?: number;
}

export interface VfsCompileCacheOptions {
  readonly maxCompiledModules?: number;
  readonly maxDigests?: number;
  /** Injectable compiler hook (defaults to `WebAssembly.compile`) for deterministic testing/instrumentation. */
  readonly compileModule?: (
    bytes: Uint8Array,
    profile: ExecutableProfile,
  ) => Promise<WebAssembly.Module>;
}

export interface CompileCacheStats {
  readonly compileHits: number;
  readonly compileMisses: number;
  readonly digestHits: number;
  readonly digestMisses: number;
  readonly metadataOnlyHits: number;
  readonly cachedModules: number;
  readonly cachedDigests: number;
}

interface ShebangResolution {
  readonly imageLease: CapturedImageLease;
  readonly scriptLease: CapturedImageLease | undefined;
  readonly scriptPath: Uint8Array | undefined;
  readonly resolvedPath: Uint8Array;
  readonly argv: readonly string[];
  readonly precompiled?: {
    readonly module: WebAssembly.Module;
    readonly digest: string;
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function formatProfileKey(profile: ExecutableProfile): string {
  return JSON.stringify([
    profile.abi,
    profile.interruptible,
    profile.wafflifyProfile,
    profile.maxMemoryPages ?? null,
    profile.allowedImportModules ? Array.from(profile.allowedImportModules).sort() : null,
    profile.features ? Array.from(profile.features).sort() : [],
  ]);
}

/** Parse POSIX `#! interpreter [optional-arg]` from the first <= 256 bytes of a pinned revision. */
function parseShebang(
  header: Uint8Array,
): { readonly interpreter: string; readonly arg?: string } | undefined {
  if (header.byteLength < 2 || header[0] !== 0x23 || header[1] !== 0x21) return undefined;
  let end = header.byteLength;
  for (let i = 2; i < header.byteLength; i++) {
    if (header[i] === 0x0a || header[i] === 0x0d || header[i] === 0x00) {
      end = i;
      break;
    }
  }
  const line = utf8Decoder.decode(header.subarray(2, end)).trim();
  if (line.length === 0) return undefined;
  let split = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      split = i;
      break;
    }
  }
  if (split < 0) return { interpreter: line };
  const interpreter = line.slice(0, split);
  const rest = line.slice(split + 1).trim();
  return rest.length > 0 ? { interpreter, arg: rest } : { interpreter };
}

/** Extract a relative path suffix if `targetPath` lexically sits inside `rootPrefix`. */
function extractRelativeUnderPrefix(
  targetPath: Uint8Array,
  rootPrefix: Uint8Array,
): Uint8Array | undefined {
  const target = parseBytePath(targetPath);
  const prefix = parseBytePath(rootPrefix);
  if (!target.absolute || !prefix.absolute) return undefined;
  if (target.components.length <= prefix.components.length) return undefined;
  for (let i = 0; i < prefix.components.length; i++) {
    const a = target.components[i]!;
    const b = prefix.components[i]!;
    if (a.byteLength !== b.byteLength) return undefined;
    for (let j = 0; j < a.byteLength; j++) {
      if (a[j] !== b[j]) return undefined;
    }
  }
  const tail = target.components.slice(prefix.components.length);
  for (const seg of tail) {
    if (seg.byteLength === 2 && seg[0] === 0x2e && seg[1] === 0x2e) return undefined;
  }
  return joinPathComponents(tail, false);
}

/** Read an exact byte slice directly from a pinned immutable `ContentRoot` revision (zero TOCTOU). */
export async function readRevisionRange(
  driver: FilesystemDriver,
  revision: ContentRoot,
  offset: bigint,
  length: number,
): Promise<Uint8Array> {
  if (offset < 0n || !Number.isSafeInteger(length) || length < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid revision read range");
  }
  if (offset >= revision.size || length === 0) return new Uint8Array(0);
  const avail = revision.size - offset;
  const take = avail < BigInt(length) ? Number(avail) : length;
  const out = new Uint8Array(take);
  const n = await readFromRevision(driver, revision, out, offset);
  return n === take ? out : out.subarray(0, n);
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (limit <= 0) return;
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Ordinary VFS Wasm executable admission and verified-digest compile cache (Spec §11.2):
 * - Separates permission/metadata checks (`metadataVersion`) from compiled code reuse (`sha256 + profile`).
 * - `chmod` invalidates permission admission immediately without recompiling identical bytes.
 * - Content overwrite produces a non-reusable `contentVersion` and new digest, preventing stale code reuse.
 * - Persisted `diskfs` stage digests and cached digests enable true 0-`readPages` metadata-only hits.
 * - Runs mandatory built-in Wasm binary, ABI import, memory-ceiling, and Wafflify profile validation.
 * - Failed compilations are evicted immediately and never poison future retries.
 */
function captureNextExecLease(
  engine: VfsEngine,
  rawPath: Uint8Array,
  caller: CallerContext,
  insideRoot: { readonly root: VfsRootedFilesystem; readonly rel: Uint8Array } | undefined,
): Promise<CapturedImageLease> {
  if (insideRoot) {
    return engine.captureImageLeaseFromRoot(insideRoot.root, insideRoot.rel, caller);
  }
  return engine.captureImageLease(rawPath, caller);
}

async function releaseShebangLeases(
  engine: VfsEngine,
  currentLease: CapturedImageLease | undefined,
  firstScriptLease: CapturedImageLease | undefined,
): Promise<void> {
  if (currentLease && currentLease !== firstScriptLease) {
    await engine.releaseImageLease(currentLease).catch(() => {});
  }
  if (firstScriptLease) {
    await engine.releaseImageLease(firstScriptLease).catch(() => {});
  }
}

async function defaultCompileModule(
  bytes: Uint8Array,
  profile: ExecutableProfile,
): Promise<WebAssembly.Module> {
  const needsInterrupt =
    profile.interruptible ||
    profile.wafflifyProfile === "wafflify" ||
    profile.wafflifyProfile === "supervised-thread";
  try {
    if (needsInterrupt) {
      const { compileInterruptible } = await import("../../interrupt/loader.js");
      const rewriteProfile =
        profile.wafflifyProfile === "supervised-thread" ? "supervised-thread" : "ordinary";
      return await compileInterruptible(bytes, rewriteProfile);
    }
    return await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>);
  } catch (err) {
    if (err instanceof VfsErrnoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new VfsErrnoError(Errno.ENOEXEC, `WebAssembly compilation failed: ${msg}`);
  }
}

export class VfsCompileCache {
  private readonly maxCompiledModules: number;
  private readonly maxDigests: number;
  private readonly compileFn: (
    bytes: Uint8Array,
    profile: ExecutableProfile,
  ) => Promise<WebAssembly.Module>;

  private readonly digests = new Map<string, string>();
  private readonly modules = new Map<string, Promise<WebAssembly.Module>>();

  private compileHits = 0;
  private compileMisses = 0;
  private digestHits = 0;
  private digestMisses = 0;
  private metadataOnlyHits = 0;

  constructor(options: VfsCompileCacheOptions = {}) {
    this.maxCompiledModules = options.maxCompiledModules ?? DEFAULT_COMPILE_CACHE_ENTRIES;
    this.maxDigests = options.maxDigests ?? DEFAULT_DIGEST_CACHE_ENTRIES;
    this.compileFn = options.compileModule ?? defaultCompileModule;
  }

  get stats(): CompileCacheStats {
    return {
      compileHits: this.compileHits,
      compileMisses: this.compileMisses,
      digestHits: this.digestHits,
      digestMisses: this.digestMisses,
      metadataOnlyHits: this.metadataOnlyHits,
      cachedModules: this.modules.size,
      cachedDigests: this.digests.size,
    };
  }

  /**
   * Pre-populate a verified SHA-256 digest for `(fileIdentity, contentVersion)`.
   * Does not touch `contentVersion`, `metadataVersion`, or POSIX timestamps.
   */
  registerVerifiedDigest(
    fileIdentity: FileIdentity,
    contentVersion: ContentVersion,
    sha256Hex: string,
  ): void {
    const key = `${fileIdentity}\0${contentVersion}`;
    lruSet(this.digests, key, sha256Hex.toLowerCase(), this.maxDigests);
  }

  lookupVerifiedDigest(
    fileIdentity: FileIdentity,
    contentVersion: ContentVersion,
  ): string | undefined {
    return lruGet(this.digests, `${fileIdentity}\0${contentVersion}`);
  }

  /**
   * Admit, validate, and compile an ordinary VFS executable from ONE retained `CapturedImageLease`.
   * When `resourceRootPath` is specified, opens the inode-bound generation root FIRST and admits
   * the executable against THAT pinned generation so activation swaps never split exe & resources.
   */
  async admitExecutable(
    engine: VfsEngine,
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    options: AdmitExecutableOptions = {},
  ): Promise<AdmittedExecutable> {
    const profile = options.profile ?? DEFAULT_EXECUTABLE_PROFILE;
    const profileKey = formatProfileKey(profile);
    const maxBytes = options.maxExecutableBytes ?? DEFAULT_MAX_EXECUTABLE_BYTES;
    const rawPath = encodeBytePath(path);
    const initialArgv = options.argv ? Array.from(options.argv) : [utf8Decoder.decode(rawPath)];
    // Validate & encode all optional resource/relative paths BEFORE pinning `rawResourceRoot`
    // so malformed inputs can never leak a pinned root handle!
    const rawResourceRootPath =
      options.resourceRootPath !== undefined ? encodeBytePath(options.resourceRootPath) : undefined;
    let rawRelativeUnderRoot: Uint8Array | undefined;
    if (rawResourceRootPath !== undefined) {
      rawRelativeUnderRoot =
        options.executableRelativePath !== undefined
          ? encodeBytePath(options.executableRelativePath)
          : extractRelativeUnderPrefix(rawPath, rawResourceRootPath);
    }

    let rawResourceRoot: VfsRootedFilesystem | undefined;
    let resolved: ShebangResolution | undefined;
    try {
      let captureInsideRoot:
        | { readonly root: VfsRootedFilesystem; readonly rel: Uint8Array }
        | undefined;
      if (rawResourceRootPath !== undefined) {
        rawResourceRoot = await engine.openRoot(
          rawResourceRootPath,
          { binding: "inode", absoluteSymlinks: "in-root" },
          caller,
        );
        if (rawRelativeUnderRoot) {
          captureInsideRoot = { root: rawResourceRoot, rel: rawRelativeUnderRoot };
        }
      }

      resolved = await this.resolveWithShebangs(
        engine,
        rawPath,
        caller,
        initialArgv,
        profileKey,
        Boolean(options.validateWasm),
        captureInsideRoot,
      );

      // If caller passed a non-prefixed resourceRootPath, verify the admitted target actually
      // belongs to that pinned generation directory (rejecting split-generation races with ESTALE).
      if (rawResourceRoot && !captureInsideRoot) {
        const primaryLease = resolved.scriptLease ?? resolved.imageLease;
        const under = await engine.isInodeUnderRoot(
          primaryLease.mountId,
          primaryLease.retainedInode,
          rawResourceRoot.mountId,
          rawResourceRoot.rootInode,
        );
        if (!under) {
          throw new VfsErrnoError(
            Errno.ESTALE,
            "Executable and resourceRootPath do not belong to the same generation",
          );
        }
      }

      if (resolved.imageLease.revision.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(
          Errno.ENOMEM,
          "Executable exceeds maxExecutableBytes admission limit",
        );
      }

      const compiled = resolved.precompiled
        ? {
            module: resolved.precompiled.module,
            digest: resolved.precompiled.digest,
            compileCacheHit: true,
            digestCacheHit: true,
            metadataOnlyHit: true,
          }
        : await this.compileFromLease(
            resolved.imageLease,
            profile,
            profileKey,
            options.validateWasm,
          );

      const readOnlyRoot = rawResourceRoot
        ? createReadOnlyResourceRoot(rawResourceRoot)
        : undefined;
      return this.buildAdmittedResult(engine, resolved, compiled, profileKey, readOnlyRoot);
    } catch (err) {
      if (resolved?.scriptLease) {
        await engine.releaseImageLease(resolved.scriptLease).catch(() => {});
      }
      if (resolved) {
        await engine.releaseImageLease(resolved.imageLease).catch(() => {});
      }
      if (rawResourceRoot) await rawResourceRoot.close().catch(() => {});
      throw err;
    }
  }

  /**
   * Exact-byte executable adoption (Spec §11.2): verifies the target matches `expectedVersion`,
   * conditionally promotes execute bits without touching `contentVersion`, and admits the file
   * (preserving script identity across `#!` shebang resolution) without conferring deletion ownership.
   */
  async adoptExecutable(
    engine: VfsEngine,
    path: BytePath,
    expectedVersion: Pick<InodeVersion, "file" | "content">,
    caller: CallerContext = ROOT_CALLER,
    options: AdmitExecutableOptions & { readonly promoteExecMode?: number } = {},
  ): Promise<AdmittedExecutable> {
    const rawPath = encodeBytePath(path);
    const st = await engine.statPath(rawPath, { follow: true, caller });
    if (st.kind !== "file") {
      throw new VfsErrnoError(Errno.EACCES, "Adoption target is not a regular file");
    }
    if (
      st.version.file !== expectedVersion.file ||
      st.version.content !== expectedVersion.content
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Executable revision changed before adoption");
    }
    if ((st.mode & 0o111) === 0) {
      const nextMode = options.promoteExecMode ?? (st.mode | 0o111) & 0o7777;
      const parentRef = await engine.openParentRootForPath(rawPath, caller);
      try {
        await parentRef.parentRoot.chmod(parentRef.leaf, nextMode, { ifVersion: st.version });
      } finally {
        await parentRef.parentRoot.close();
      }
    }
    const admitted = await this.admitExecutable(engine, rawPath, caller, options);
    if (
      admitted.requestedFileIdentity !== expectedVersion.file ||
      admitted.requestedContentVersion !== expectedVersion.content
    ) {
      await admitted.release();
      throw new VfsErrnoError(Errno.ESTALE, "Executable changed concurrently during adoption");
    }
    return admitted;
  }

  private buildAdmittedResult(
    engine: VfsEngine,
    resolved: ShebangResolution,
    compiled: {
      readonly module: WebAssembly.Module;
      readonly digest: string;
      readonly compileCacheHit: boolean;
      readonly digestCacheHit: boolean;
      readonly metadataOnlyHit: boolean;
    },
    profileKey: string,
    resourceRoot: ReadOnlyResourceRoot | undefined,
  ): AdmittedExecutable {
    const { imageLease, scriptLease, scriptPath, resolvedPath, argv } = resolved;
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      if (resourceRoot) await resourceRoot.close().catch(() => {});
      if (scriptLease) await engine.releaseImageLease(scriptLease).catch(() => {});
      await engine.releaseImageLease(imageLease).catch(() => {});
    };

    const lease: ExecutableLease = {
      fileIdentity: imageLease.record.fileIdentity,
      contentVersion: imageLease.revision.contentVersion,
      metadataVersion: imageLease.record.metadataVersion,
      namespaceGeneration: imageLease.entryVersion ?? "",
      resolvedPath,
      imageLease,
      digest: compiled.digest,
      size: imageLease.revision.size,
      ...(resourceRoot ? { resourceRoot } : {}),
      readRange: (offset, length) =>
        readRevisionRange(imageLease.driver, imageLease.revision, offset, length),
      readAll: () =>
        readRevisionRange(
          imageLease.driver,
          imageLease.revision,
          0n,
          Number(imageLease.revision.size),
        ),
      release,
    };

    const wrappedScript: ScriptLease | undefined = scriptLease
      ? {
          fileIdentity: scriptLease.record.fileIdentity,
          contentVersion: scriptLease.revision.contentVersion,
          metadataVersion: scriptLease.record.metadataVersion,
          resolvedPath: scriptPath ?? resolvedPath,
          imageLease: scriptLease,
          size: scriptLease.revision.size,
          readRange: (offset, length) =>
            readRevisionRange(scriptLease.driver, scriptLease.revision, offset, length),
          readAll: () =>
            readRevisionRange(
              scriptLease.driver,
              scriptLease.revision,
              0n,
              Number(scriptLease.revision.size),
            ),
        }
      : undefined;

    const requestedLease = scriptLease ?? imageLease;
    return {
      lease,
      ...(wrappedScript ? { scriptLease: wrappedScript } : {}),
      requestedFileIdentity: requestedLease.record.fileIdentity,
      requestedContentVersion: requestedLease.revision.contentVersion,
      module: compiled.module,
      argv,
      profileKey,
      compileCacheHit: compiled.compileCacheHit,
      digestCacheHit: compiled.digestCacheHit,
      metadataOnlyHit: compiled.metadataOnlyHit,
      release,
    };
  }

  private async resolveWithShebangs(
    engine: VfsEngine,
    initialPath: Uint8Array,
    caller: CallerContext,
    initialArgv: readonly string[],
    profileKey: string,
    hasCustomValidator: boolean,
    initialCaptureInsideRoot:
      | { readonly root: VfsRootedFilesystem; readonly rel: Uint8Array }
      | undefined,
  ): Promise<ShebangResolution> {
    const state: {
      currentLease?: CapturedImageLease;
      firstScriptLease?: CapturedImageLease;
      firstScriptPath?: Uint8Array;
    } = {};
    try {
      return await this.runShebangLoop(
        engine,
        initialPath,
        caller,
        initialArgv,
        profileKey,
        hasCustomValidator,
        initialCaptureInsideRoot,
        state,
      );
    } catch (err) {
      await releaseShebangLeases(engine, state.currentLease, state.firstScriptLease);
      throw err;
    }
  }

  private async runShebangLoop(
    engine: VfsEngine,
    initialPath: Uint8Array,
    caller: CallerContext,
    initialArgv: readonly string[],
    profileKey: string,
    hasCustomValidator: boolean,
    initialCaptureInsideRoot:
      | { readonly root: VfsRootedFilesystem; readonly rel: Uint8Array }
      | undefined,
    state: {
      currentLease?: CapturedImageLease;
      firstScriptLease?: CapturedImageLease;
      firstScriptPath?: Uint8Array;
    },
  ): Promise<ShebangResolution> {
    let rawPath = initialPath;
    let argv = initialArgv;
    let captureInsideRoot = initialCaptureInsideRoot;
    for (let depth = 0; depth <= MAX_SHEBANG_DEPTH; depth++) {
      state.currentLease = await captureNextExecLease(engine, rawPath, caller, captureInsideRoot);
      captureInsideRoot = undefined;
      const hop = await this.inspectExecHop(
        state.currentLease,
        rawPath,
        argv,
        profileKey,
        hasCustomValidator,
      );
      if (hop.kind === "done") {
        return {
          imageLease: state.currentLease,
          scriptLease: state.firstScriptLease,
          scriptPath: state.firstScriptPath,
          resolvedPath: new Uint8Array(rawPath),
          argv,
          ...(hop.precompiled ? { precompiled: hop.precompiled } : {}),
        };
      }
      const hopLease = state.currentLease;
      state.currentLease = undefined;
      if (state.firstScriptLease) {
        await engine.releaseImageLease(hopLease);
      } else {
        state.firstScriptLease = hopLease;
        state.firstScriptPath = new Uint8Array(rawPath);
      }
      argv = hop.nextArgv;
      rawPath = hop.nextPath;
    }
    throw new VfsErrnoError(Errno.ELOOP, "Too many shebang interpreter indirections");
  }

  private async inspectExecHop(
    lease: CapturedImageLease,
    rawPath: Uint8Array,
    argv: readonly string[],
    profileKey: string,
    hasCustomValidator: boolean,
  ): Promise<
    | {
        readonly kind: "done";
        readonly precompiled?: { readonly module: WebAssembly.Module; readonly digest: string };
      }
    | {
        readonly kind: "shebang";
        readonly nextPath: Uint8Array;
        readonly nextArgv: readonly string[];
      }
  > {
    const precompiled = await this.tryMetadataOnlyHit(lease, profileKey, hasCustomValidator);
    if (precompiled) return { kind: "done", precompiled };
    const head = await readRevisionRange(lease.driver, lease.revision, 0n, MAX_SHEBANG_BYTES);
    const shebang = parseShebang(head);
    if (!shebang) {
      if (!isWasmBinaryHeader(head)) {
        throw new VfsErrnoError(
          Errno.ENOEXEC,
          "Executable is neither a valid Wasm module nor a #! script",
        );
      }
      return { kind: "done" };
    }
    const scriptPathStr = utf8Decoder.decode(rawPath);
    const nextArgv = shebang.arg
      ? [shebang.interpreter, shebang.arg, scriptPathStr, ...argv.slice(1)]
      : [shebang.interpreter, scriptPathStr, ...argv.slice(1)];
    return { kind: "shebang", nextPath: encodeBytePath(shebang.interpreter), nextArgv };
  }

  private async tryMetadataOnlyHit(
    imageLease: CapturedImageLease,
    profileKey: string,
    hasCustomValidator: boolean,
  ): Promise<{ readonly module: WebAssembly.Module; readonly digest: string } | undefined> {
    if (hasCustomValidator) return undefined;
    const preDigest =
      imageLease.revision.verifiedDigest ??
      this.lookupVerifiedDigest(imageLease.record.fileIdentity, imageLease.revision.contentVersion);
    if (preDigest === undefined) return undefined;
    const cachedMod = lruGet(this.modules, `${preDigest}\0${profileKey}`);
    if (!cachedMod) return undefined;
    const mod = await cachedMod;
    this.digestHits++;
    this.compileHits++;
    this.metadataOnlyHits++;
    return { module: mod, digest: preDigest };
  }

  private async compileFromLease(
    imageLease: CapturedImageLease,
    profile: ExecutableProfile,
    profileKey: string,
    validateWasm?: (bytes: Uint8Array, lease: CapturedImageLease) => void | Promise<void>,
  ): Promise<{
    readonly module: WebAssembly.Module;
    readonly digest: string;
    readonly compileCacheHit: boolean;
    readonly digestCacheHit: boolean;
    readonly metadataOnlyHit: boolean;
  }> {
    const digestKey = `${imageLease.record.fileIdentity}\0${imageLease.revision.contentVersion}`;
    const knownDigest = imageLease.revision.verifiedDigest ?? lruGet(this.digests, digestKey);
    if (knownDigest !== undefined) {
      this.digestHits++;
      const modKey = `${knownDigest}\0${profileKey}`;
      const cachedMod = lruGet(this.modules, modKey);
      if (cachedMod && !validateWasm) {
        this.compileHits++;
        this.metadataOnlyHits++;
        return {
          module: await cachedMod,
          digest: knownDigest,
          compileCacheHit: true,
          digestCacheHit: true,
          metadataOnlyHit: true,
        };
      }
    } else {
      this.digestMisses++;
    }

    const bytes = await readRevisionRange(
      imageLease.driver,
      imageLease.revision,
      0n,
      Number(imageLease.revision.size),
    );
    // Mandatory built-in Wasm binary, ABI import, memory-ceiling, and Wafflify profile gate!
    validateWasmBinaryAndProfile(bytes, profile);
    if (validateWasm) {
      // Pass a defensive copy so custom validators can never mutate the bytes hashed/compiled!
      await validateWasm(new Uint8Array(bytes), imageLease);
    }

    let digest = knownDigest;
    if (digest === undefined) {
      const hasher = new Sha256Hasher();
      hasher.update(bytes);
      digest = bytesToHex(hasher.digest());
      // Install verified digest ONLY if the inode still holds this exact contentVersion!
      const current = await imageLease.driver
        .getattr(ROOT_CALLER, imageLease.retainedInode)
        .catch(() => undefined);
      if (current && current.contentVersion === imageLease.revision.contentVersion) {
        lruSet(this.digests, digestKey, digest, this.maxDigests);
      }
    }

    const modKey = `${digest}\0${profileKey}`;
    const existing = lruGet(this.modules, modKey);
    if (existing) {
      this.compileHits++;
      return {
        module: await existing,
        digest,
        compileCacheHit: true,
        digestCacheHit: knownDigest !== undefined,
        metadataOnlyHit: false,
      };
    }

    this.compileMisses++;
    const compilePromise = this.compileFn(bytes, profile);
    lruSet(this.modules, modKey, compilePromise, this.maxCompiledModules);
    try {
      const mod = await compilePromise;
      return {
        module: mod,
        digest,
        compileCacheHit: false,
        digestCacheHit: knownDigest !== undefined,
        metadataOnlyHit: false,
      };
    } catch (err) {
      // Evict failed compilation immediately so poison rejections are never cached!
      if (this.modules.get(modKey) === compilePromise) {
        this.modules.delete(modKey);
      }
      throw err;
    }
  }
}
