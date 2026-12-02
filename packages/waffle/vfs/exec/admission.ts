import { encodeBytePath } from "../bytes.js";
import { Sha256Hasher } from "../diskfs/crc32.js";
import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsRootedFilesystem } from "../rooted.js";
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

const PAGE_SIZE = 4096;
const PAGE_SIZE_BIG = 4096n;
const READ_BATCH_PAGES = 16;
const MAX_SHEBANG_BYTES = 256;
const MAX_SHEBANG_DEPTH = 4;
const DEFAULT_MAX_EXECUTABLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_COMPILE_CACHE_ENTRIES = 64;
const DEFAULT_DIGEST_CACHE_ENTRIES = 512;

const WASM_MAGIC_0 = 0x00;
const WASM_MAGIC_1 = 0x61; // 'a'
const WASM_MAGIC_2 = 0x73; // 's'
const WASM_MAGIC_3 = 0x6d; // 'm'
const WASM_VERSION_1 = 0x01;

const utf8Decoder = new TextDecoder();

/** Compile profile key separating Wasm ABI, interruption, Wafflify, and feature settings (Spec §11.2). */
export interface ExecutableProfile {
  readonly abi: string;
  readonly interruptible: boolean;
  readonly wafflifyProfile: string;
  readonly features?: readonly string[];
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
  readonly resourceRoot?: VfsRootedFilesystem;
  readRange(offset: bigint, length: number): Promise<Uint8Array>;
  readAll(): Promise<Uint8Array>;
  release(): Promise<void>;
}

/** Result of ordinary VFS executable admission + Wasm compilation (Spec §11.2). */
export interface AdmittedExecutable {
  readonly lease: ExecutableLease;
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
  /** Optional validator invoked on the pinned Wasm bytes before compilation (ABI/memory/Wafflify gate). */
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

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function formatProfileKey(profile: ExecutableProfile): string {
  const feats = profile.features ? Array.from(profile.features).sort().join(",") : "";
  return `${profile.abi}\0${profile.interruptible ? "1" : "0"}\0${profile.wafflifyProfile}\0${feats}`;
}

function isWasmBinaryHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === WASM_MAGIC_0 &&
    bytes[1] === WASM_MAGIC_1 &&
    bytes[2] === WASM_MAGIC_2 &&
    bytes[3] === WASM_MAGIC_3 &&
    bytes[4] === WASM_VERSION_1 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0
  );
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
  let outPos = 0;
  let curOff = offset;
  while (outPos < take) {
    const startPage = curOff / PAGE_SIZE_BIG;
    const pageOff = Number(curOff % PAGE_SIZE_BIG);
    const remaining = take - outPos;
    const pagesNeeded = Math.min(READ_BATCH_PAGES, Math.ceil((pageOff + remaining) / PAGE_SIZE));
    const pages = await driver.readPages(revision, startPage, pagesNeeded);
    let innerOff = pageOff;
    for (let i = 0; i < pages.length && outPos < take; i++) {
      const page = pages[i]!;
      const copyLen = Math.min(page.byteLength - innerOff, take - outPos);
      out.set(page.subarray(innerOff, innerOff + copyLen), outPos);
      outPos += copyLen;
      curOff += BigInt(copyLen);
      innerOff = 0;
    }
  }
  return out;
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
 * - Pre-populated verified digests (e.g. from sealed stages) enable metadata-only compile cache hits.
 * - Failed compilations are evicted immediately and never poison future retries.
 */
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
    this.compileFn =
      options.compileModule ?? ((bytes) => WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>));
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
   * Pre-populate a verified SHA-256 digest for `(fileIdentity, contentVersion)` (e.g. from a
   * streamed `FileStage` or sealed package store object). Does not touch `contentVersion`,
   * `metadataVersion`, or POSIX timestamps.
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
   * Handles `#!` shebang recursion (bounded to depth 4), enforces `+x` & `!noexec` via `VfsEngine`,
   * pins optional generation-relative `resourceRoot` read-only, and guarantees zero lease leaks on error.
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
    const initialArgv = options.argv
      ? Array.from(options.argv)
      : [utf8Decoder.decode(encodeBytePath(path))];

    const { imageLease, resolvedPath, argv } = await this.resolveWithShebangs(
      engine,
      encodeBytePath(path),
      caller,
      initialArgv,
      0,
    );

    let resourceRoot: VfsRootedFilesystem | undefined;
    try {
      if (imageLease.revision.size > BigInt(maxBytes)) {
        throw new VfsErrnoError(
          Errno.ENOMEM,
          "Executable exceeds maxExecutableBytes admission limit",
        );
      }
      if (options.resourceRootPath !== undefined) {
        resourceRoot = await engine.openRoot(
          options.resourceRootPath,
          { binding: "inode", absoluteSymlinks: "in-root" },
          caller,
        );
      }

      const compiled = await this.compileFromLease(
        imageLease,
        profile,
        profileKey,
        options.validateWasm,
      );

      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        if (resourceRoot) await resourceRoot.close().catch(() => {});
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

      return {
        lease,
        module: compiled.module,
        argv,
        profileKey,
        compileCacheHit: compiled.compileCacheHit,
        digestCacheHit: compiled.digestCacheHit,
        metadataOnlyHit: compiled.metadataOnlyHit,
        release,
      };
    } catch (err) {
      if (resourceRoot) await resourceRoot.close().catch(() => {});
      await engine.releaseImageLease(imageLease).catch(() => {});
      throw err;
    }
  }

  /**
   * Exact-byte executable adoption (Spec §11.2): verifies the target matches `expectedVersion`,
   * conditionally promotes execute bits without touching `contentVersion`, and admits the file
   * without conferring deletion ownership.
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
      admitted.lease.fileIdentity !== expectedVersion.file ||
      admitted.lease.contentVersion !== expectedVersion.content
    ) {
      await admitted.release();
      throw new VfsErrnoError(Errno.ESTALE, "Executable changed concurrently during adoption");
    }
    return admitted;
  }

  private async resolveWithShebangs(
    engine: VfsEngine,
    rawPath: Uint8Array,
    caller: CallerContext,
    argv: readonly string[],
    depth: number,
  ): Promise<{
    readonly imageLease: CapturedImageLease;
    readonly resolvedPath: Uint8Array;
    readonly argv: readonly string[];
  }> {
    if (depth > MAX_SHEBANG_DEPTH) {
      throw new VfsErrnoError(Errno.ELOOP, "Too many shebang interpreter indirections");
    }
    const imageLease = await engine.captureImageLease(rawPath, caller);
    try {
      const head = await readRevisionRange(
        imageLease.driver,
        imageLease.revision,
        0n,
        MAX_SHEBANG_BYTES,
      );
      const shebang = parseShebang(head);
      if (shebang) {
        await engine.releaseImageLease(imageLease);
        const scriptPath = utf8Decoder.decode(rawPath);
        const nextArgv = shebang.arg
          ? [shebang.interpreter, shebang.arg, scriptPath, ...argv.slice(1)]
          : [shebang.interpreter, scriptPath, ...argv.slice(1)];
        return this.resolveWithShebangs(
          engine,
          encodeBytePath(shebang.interpreter),
          caller,
          nextArgv,
          depth + 1,
        );
      }
      if (!isWasmBinaryHeader(head)) {
        throw new VfsErrnoError(
          Errno.ENOEXEC,
          "Executable is neither a valid Wasm module nor a #! script",
        );
      }
      return { imageLease, resolvedPath: new Uint8Array(rawPath), argv };
    } catch (err) {
      await engine.releaseImageLease(imageLease).catch(() => {});
      throw err;
    }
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
    const cachedDigest = lruGet(this.digests, digestKey);
    if (cachedDigest !== undefined) {
      this.digestHits++;
      const modKey = `${cachedDigest}\0${profileKey}`;
      const cachedMod = lruGet(this.modules, modKey);
      if (cachedMod && !validateWasm) {
        this.compileHits++;
        this.metadataOnlyHits++;
        return {
          module: await cachedMod,
          digest: cachedDigest,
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
    if (!isWasmBinaryHeader(bytes)) {
      throw new VfsErrnoError(Errno.ENOEXEC, "Invalid WebAssembly binary header");
    }
    if (validateWasm) {
      await validateWasm(bytes, imageLease);
    }

    let digest = cachedDigest;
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
        digestCacheHit: cachedDigest !== undefined,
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
        digestCacheHit: cachedDigest !== undefined,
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
