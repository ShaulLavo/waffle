import { encodeBytePath, isDot, isDotDot, joinPathComponents, parseBytePath } from "../bytes.js";
import { Sha256Hasher } from "../diskfs/crc32.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { Durability, OpenFile, Publication, RootedFilesystem } from "../public/types.js";
import type { BytePath, CommitReceipt, EntryVersion } from "../types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const STORE_CHUNK_BYTES = 64 * 1024;
const GENERATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface PackageFileSpec {
  /** Generation-relative path, e.g. `bin/app.wasm` or `usr/share/app/theme.txt`. */
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
  readonly uid?: number;
  readonly gid?: number;
}

export interface PackageSymlinkSpec {
  /** Generation-relative symlink path, e.g. `bin/sh`. */
  readonly path: string;
  /** Target string stored verbatim in the symlink. */
  readonly target: string;
}

export interface PackageGenerationSpec {
  readonly generationId: string;
  readonly packages: readonly { readonly name: string; readonly version: string }[];
  readonly files: readonly PackageFileSpec[];
  readonly symlinks?: readonly PackageSymlinkSpec[];
  readonly createdAt?: number;
  readonly operationPrefix?: string;
}

export interface GenerationManifestFile {
  readonly path: string;
  readonly objectId: string;
  readonly sha256: string;
  readonly mode: number;
  readonly size: number;
}

export interface GenerationManifest {
  readonly schema: 1;
  readonly generationId: string;
  readonly createdAt: number;
  readonly packages: readonly { readonly name: string; readonly version: string }[];
  readonly files: readonly GenerationManifestFile[];
  readonly symlinks: readonly PackageSymlinkSpec[];
  readonly closureDigest: string;
}

export interface PreparedGeneration {
  readonly generationId: string;
  readonly path: string;
  readonly manifest: GenerationManifest;
  readonly manifestDigest: string;
  readonly publication: Publication<Durability>;
  readonly reusedStoreObjects: number;
  readonly createdStoreObjects: number;
}

export interface ActivatedGeneration {
  readonly generationId: string;
  readonly previousGenerationId: string | undefined;
  readonly manifest: GenerationManifest;
  readonly manifestDigest: string;
  readonly publication: Publication<Durability>;
  readonly durableReceipt: CommitReceipt | undefined;
}

export interface GenerationGcResult {
  readonly activeGenerationId: string | undefined;
  readonly retainedGenerations: readonly string[];
  readonly retiredGenerations: readonly string[];
  readonly deletedStoreObjects: readonly string[];
}

export interface ClosureVerificationResult {
  readonly valid: boolean;
  readonly generationId: string;
  readonly manifest?: GenerationManifest;
  readonly manifestDigest?: string;
  readonly reasons: readonly string[];
}

export interface WpkgGenerationManagerOptions {
  /** Durability used for store, generation, and activation publications (default `"durable"`). */
  readonly durability?: Durability;
  /** Whether to create/maintain top-level `usr` -> `.wpkg/active/usr` and `bin` -> `.wpkg/active/bin`. */
  readonly manageEntrypointSymlinks?: boolean;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function comparePackageSpecs(
  a: { readonly name: string; readonly version: string },
  b: { readonly name: string; readonly version: string },
): number {
  const byName = compareStrings(a.name, b.name);
  if (byName !== 0) return byName;
  return compareStrings(a.version, b.version);
}

function compareCandidatesDesc(
  a: { readonly id: string; readonly createdAt: number },
  b: { readonly id: string; readonly createdAt: number },
): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return compareStrings(b.id, a.id);
}

function sha256Hex(bytes: Uint8Array): string {
  const h = new Sha256Hasher();
  h.update(bytes);
  const digest = h.digest();
  let out = "";
  for (let i = 0; i < digest.byteLength; i++) {
    out += digest[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function assertValidGenerationId(id: string): void {
  if (!GENERATION_ID_RE.test(id) || id === "." || id === "..") {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid generationId '${id}'`);
  }
}

function normalizeGenerationRelativePath(raw: string): string {
  if (raw.length === 0 || raw.startsWith("/") || raw.endsWith("/") || raw.includes("\0")) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid generation-relative path '${raw}'`);
  }
  const parts = raw.split("/");
  for (const seg of parts) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid generation-relative segment in '${raw}'`);
    }
  }
  const joined = parts.join("/");
  if (joined === "manifest.json") {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "Path 'manifest.json' is reserved for generation metadata",
    );
  }
  return joined;
}

function assertValidMode(mode: number): number {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid file mode ${String(mode)}`);
  }
  return mode;
}

function assertRootOwnership(uid: number | undefined, gid: number | undefined): void {
  if ((uid !== undefined && uid !== 0) || (gid !== undefined && gid !== 0)) {
    throw new VfsErrnoError(
      Errno.EPERM,
      "Public RootedFilesystem staging supports only root-owned (uid=0, gid=0) package entries",
    );
  }
}

const MAX_SYMLINK_EXPANSIONS = 40;
const TRANSITION_RECORD_PATH = ".wpkg/transition.json";

function assertValidSymlinkTargetSyntax(linkPath: string, target: string): void {
  if (typeof target !== "string" || target.length === 0 || target.includes("\0")) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid symlink target at '${linkPath}'`);
  }
  const parsed = parseBytePath(encodeBytePath(target));
  if (parsed.absolute) {
    throw new VfsErrnoError(
      Errno.EPERM,
      `Absolute symlink target '${target}' at '${linkPath}' escapes sealed generation closure`,
    );
  }
}

function resolveSymlinkStep(
  resolved: string[],
  remaining: string[],
  symlinkMap: ReadonlyMap<string, string>,
  dirPrefixes: ReadonlySet<string>,
  linkPath: string,
  expansions: { count: number },
): boolean {
  const seg = remaining.shift()!;
  if (seg.length === 0 || seg === ".") return true;
  if (seg === "..") {
    if (resolved.length === 0) {
      throw new VfsErrnoError(
        Errno.EPERM,
        `Symlink chain from '${linkPath}' escapes sealed generation root`,
      );
    }
    resolved.pop();
    return true;
  }
  resolved.push(seg);
  const candidate = resolved.join("/");
  const target = symlinkMap.get(candidate);
  if (target !== undefined) {
    expansions.count++;
    if (expansions.count > MAX_SYMLINK_EXPANSIONS) {
      throw new VfsErrnoError(Errno.ELOOP, `Symlink loop or excessive chain at '${linkPath}'`);
    }
    assertValidSymlinkTargetSyntax(candidate, target);
    resolved.pop();
    remaining.unshift(...target.split("/"));
    return true;
  }
  // POSIX lookup terminates with ENOENT or ENOTDIR when traversing through a missing path or non-directory.
  if (remaining.length > 0 && !dirPrefixes.has(candidate)) {
    return false;
  }
  return true;
}

function validateSingleSymlinkClosure(
  sym: PackageSymlinkSpec,
  symlinkMap: ReadonlyMap<string, string>,
  dirPrefixes: ReadonlySet<string>,
): void {
  const resolved = sym.path.split("/").slice(0, -1);
  const remaining = sym.target.split("/");
  // Count the starting symlink expansion itself to match POSIX/engine SYMLOOP_MAX = 40.
  const expansions = { count: 1 };
  while (remaining.length > 0) {
    const keepGoing = resolveSymlinkStep(
      resolved,
      remaining,
      symlinkMap,
      dirPrefixes,
      sym.path,
      expansions,
    );
    if (!keepGoing) return;
  }
}

function assertSymlinkClosureWithinGeneration(
  symlinks: readonly PackageSymlinkSpec[],
  dirPrefixes: ReadonlySet<string>,
): void {
  const symlinkMap = new Map<string, string>();
  for (const sym of symlinks) {
    assertValidSymlinkTargetSyntax(sym.path, sym.target);
    symlinkMap.set(sym.path, sym.target);
  }
  for (const sym of symlinks) {
    validateSingleSymlinkClosure(sym, symlinkMap, dirPrefixes);
  }
}

function assertValidSymlinkTargetInGeneration(linkPath: string, target: string): void {
  assertValidSymlinkTargetSyntax(linkPath, target);
}

function registerPathWithoutConflicts(
  path: string,
  leafPaths: Set<string>,
  dirPrefixes: Set<string>,
): void {
  if (leafPaths.has(path) || dirPrefixes.has(path)) {
    throw new VfsErrnoError(Errno.EEXIST, `Conflicting or duplicate generation path '${path}'`);
  }
  const parts = path.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = i === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
    if (leafPaths.has(prefix)) {
      throw new VfsErrnoError(
        Errno.ENOTDIR,
        `Path '${path}' conflicts with non-directory ancestor '${prefix}'`,
      );
    }
    dirPrefixes.add(prefix);
  }
  leafPaths.add(path);
}

/**
 * Compute store object ID incorporating BOTH SHA-256 content digest AND sealed attributes
 * (mode, uid, gid) so identical bytes with different execute bits never share one inode (Spec §11.1).
 */
export function computeStoreObjectId(sha256: string, mode: number, uid = 0, gid = 0): string {
  const validMode = assertValidMode(mode);
  assertRootOwnership(uid, gid);
  const modeOctal = validMode.toString(8).padStart(4, "0");
  return `${sha256.toLowerCase()}-m${modeOctal}-u0-g0`;
}

function computeClosureDigest(
  files: readonly GenerationManifestFile[],
  symlinks: readonly PackageSymlinkSpec[],
): string {
  const canonical = JSON.stringify({
    files: files.map((f) => [f.path, f.objectId, f.sha256, f.mode, f.size]),
    symlinks: symlinks.map((s) => [s.path, s.target]),
  });
  return sha256Hex(enc.encode(canonical));
}

async function ensureDir(root: RootedFilesystem, path: string): Promise<void> {
  try {
    await root.mkdir(path, { mode: 0o755, recursive: true });
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) return;
    throw err;
  }
}

async function ensureParentDirs(root: RootedFilesystem, relPath: string): Promise<void> {
  const idx = relPath.lastIndexOf("/");
  if (idx <= 0) return;
  await ensureDir(root, relPath.slice(0, idx));
}

async function listDirNames(root: RootedFilesystem, path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const page of root.readdir(path)) {
    for (const entry of page) {
      out.push(dec.decode(entry.name));
    }
  }
  out.sort();
  return out;
}

async function statOrUndefined(
  root: RootedFilesystem,
  path: BytePath,
  follow = false,
): Promise<Awaited<ReturnType<RootedFilesystem["stat"]>> | undefined> {
  try {
    return await root.stat(path, { follow });
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
    throw err;
  }
}

async function hashFileBounded(root: RootedFilesystem, path: string): Promise<string> {
  const reader = await root.openRevision(path);
  try {
    const hasher = new Sha256Hasher();
    const buf = new Uint8Array(STORE_CHUNK_BYTES);
    let offset = 0n;
    while (offset < reader.size) {
      const n = await reader.read(buf, offset);
      if (n <= 0) break;
      hasher.update(buf.subarray(0, n));
      offset += BigInt(n);
    }
    const digest = hasher.digest();
    let out = "";
    for (let i = 0; i < digest.byteLength; i++) {
      out += digest[i]!.toString(16).padStart(2, "0");
    }
    return out;
  } finally {
    await reader.close();
  }
}

async function writeChunkedToStage(
  stage: { write(chunk: Uint8Array): Promise<void> },
  bytes: Uint8Array,
): Promise<void> {
  for (let off = 0; off < bytes.byteLength; off += STORE_CHUNK_BYTES) {
    const end = Math.min(bytes.byteLength, off + STORE_CHUNK_BYTES);
    await stage.write(bytes.subarray(off, end));
  }
}

function parseManifestPackage(item: unknown): { readonly name: string; readonly version: string } {
  if (!item || typeof item !== "object") {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid package record in manifest.json");
  }
  const rec = item as Record<string, unknown>;
  if (
    typeof rec.name !== "string" ||
    rec.name.length === 0 ||
    typeof rec.version !== "string" ||
    rec.version.length === 0
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid package name/version in manifest.json");
  }
  return { name: rec.name, version: rec.version };
}

function parseManifestFile(
  item: unknown,
  leafPaths: Set<string>,
  dirPrefixes: Set<string>,
): GenerationManifestFile {
  if (!item || typeof item !== "object") {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid file record in manifest.json");
  }
  const rec = item as Record<string, unknown>;
  if (
    typeof rec.path !== "string" ||
    typeof rec.objectId !== "string" ||
    typeof rec.sha256 !== "string" ||
    typeof rec.mode !== "number" ||
    typeof rec.size !== "number"
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Malformed file entry in manifest.json");
  }
  const path = normalizeGenerationRelativePath(rec.path);
  if (!SHA256_HEX_RE.test(rec.sha256)) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid sha256 in manifest.json for '${path}'`);
  }
  const mode = assertValidMode(rec.mode);
  if (!Number.isSafeInteger(rec.size) || rec.size < 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid size in manifest.json for '${path}'`);
  }
  if (rec.objectId !== computeStoreObjectId(rec.sha256, mode, 0, 0)) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid objectId in manifest.json for '${path}'`);
  }
  registerPathWithoutConflicts(path, leafPaths, dirPrefixes);
  return { path, objectId: rec.objectId, sha256: rec.sha256, mode, size: rec.size };
}

function parseManifestSymlink(
  item: unknown,
  leafPaths: Set<string>,
  dirPrefixes: Set<string>,
): PackageSymlinkSpec {
  if (!item || typeof item !== "object") {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid symlink record in manifest.json");
  }
  const rec = item as Record<string, unknown>;
  if (typeof rec.path !== "string" || typeof rec.target !== "string") {
    throw new VfsErrnoError(Errno.EINVAL, "Malformed symlink entry in manifest.json");
  }
  const path = normalizeGenerationRelativePath(rec.path);
  assertValidSymlinkTargetInGeneration(path, rec.target);
  registerPathWithoutConflicts(path, leafPaths, dirPrefixes);
  return { path, target: rec.target };
}

function parseGenerationManifest(bytes: Uint8Array): GenerationManifest {
  const parsed = JSON.parse(dec.decode(bytes)) as Record<string, unknown> | null;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.schema !== 1 ||
    typeof parsed.generationId !== "string" ||
    typeof parsed.createdAt !== "number" ||
    !Number.isFinite(parsed.createdAt) ||
    !Array.isArray(parsed.packages) ||
    !Array.isArray(parsed.files) ||
    !Array.isArray(parsed.symlinks) ||
    typeof parsed.closureDigest !== "string" ||
    !SHA256_HEX_RE.test(parsed.closureDigest)
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid generation manifest.json");
  }
  assertValidGenerationId(parsed.generationId);
  const leafPaths = new Set<string>();
  const dirPrefixes = new Set<string>();
  const packages = parsed.packages.map((item) => parseManifestPackage(item));
  const files = parsed.files.map((item) => parseManifestFile(item, leafPaths, dirPrefixes));
  const symlinks = parsed.symlinks.map((item) =>
    parseManifestSymlink(item, leafPaths, dirPrefixes),
  );
  assertSymlinkClosureWithinGeneration(symlinks, dirPrefixes);
  return {
    schema: 1,
    generationId: parsed.generationId,
    createdAt: parsed.createdAt,
    packages,
    files,
    symlinks,
    closureDigest: parsed.closureDigest,
  };
}

function assertExpectedActiveVersion(
  activeStat: Awaited<ReturnType<RootedFilesystem["stat"]>> | undefined,
  expected: EntryVersion | undefined,
): void {
  if (expected === undefined) return;
  if (
    !activeStat ||
    activeStat.version.file !== expected.file ||
    activeStat.version.entry !== expected.entry ||
    activeStat.version.content !== expected.content ||
    activeStat.version.metadata !== expected.metadata
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "Active generation version mismatch");
  }
}

function generationIdFromActiveLink(targetBytes: Uint8Array): string {
  const target = dec.decode(targetBytes);
  const prefix = "generations/";
  if (!target.startsWith(prefix)) {
    throw new VfsErrnoError(Errno.EINVAL, `Unexpected .wpkg/active target '${target}'`);
  }
  const id = target.slice(prefix.length);
  assertValidGenerationId(id);
  return id;
}

/**
 * Userland sealed package generation manager built strictly on Waffle's generic VFS primitives
 * (`stageFile`, `seal`, `replaceFile`, `stageTree`, `linkFrom`, `publishTree`, `replaceSymlink` CAS,
 * `unpublishTree`, `flock`, conditional `unlink`) with zero kernel package policy (Spec §11.1).
 */
export class WpkgGenerationManager {
  private readonly root: RootedFilesystem;
  private readonly durability: Durability;
  private readonly manageEntrypointSymlinks: boolean;
  private opCounter = 0;

  constructor(root: RootedFilesystem, options: WpkgGenerationManagerOptions = {}) {
    this.root = root;
    this.durability = options.durability ?? "durable";
    this.manageEntrypointSymlinks = options.manageEntrypointSymlinks ?? true;
  }

  private nextOpId(prefix: string): string {
    this.opCounter++;
    const safePrefix = prefix.slice(0, 64);
    return `${safePrefix}-${crypto.randomUUID()}-${this.opCounter}`;
  }

  /** Serialize activation, preparation, rollback, and GC through `/.wpkg/lock` (Spec §11.1). */
  async withPackageLock<T>(fn: () => Promise<T>): Promise<T> {
    await ensureDir(this.root, ".wpkg");
    await ensureDir(this.root, ".wpkg/store");
    await ensureDir(this.root, ".wpkg/generations");
    const lockFile: OpenFile = await this.root.open(".wpkg/lock", {
      access: "readwrite",
      create: true,
      mode: 0o644,
    });
    try {
      await lockFile.lock({ style: "flock", type: "exclusive", wait: true });
      return await fn();
    } finally {
      await lockFile.lock({ style: "flock", type: "unlock" }).catch(() => {});
      await lockFile.close().catch(() => {});
    }
  }

  /** Return the currently active generation ID from `.wpkg/active`, or `undefined` if none activated. */
  async getActiveGenerationId(): Promise<string | undefined> {
    const st = await statOrUndefined(this.root, ".wpkg/active", false);
    if (!st) return undefined;
    if (st.kind !== "symlink") {
      throw new VfsErrnoError(Errno.EINVAL, ".wpkg/active is not a symlink");
    }
    return generationIdFromActiveLink(await this.root.readlink(".wpkg/active"));
  }

  /** Return the durably recorded immediate predecessor generation ID (serialized & crash-safe). */
  getPreviousGenerationId(): Promise<string | undefined> {
    return this.withPackageLock(() => this.getPreviousGenerationIdLocked());
  }

  private async getPreviousGenerationIdLocked(): Promise<string | undefined> {
    const activeId = await this.getActiveGenerationId();
    const transition = await this.readTransitionRecord();
    if (
      transition &&
      activeId !== undefined &&
      transition.to === activeId &&
      transition.from !== activeId
    ) {
      return transition.from;
    }
    const st = await statOrUndefined(this.root, ".wpkg/previous", false);
    if (!st || st.kind !== "symlink") return undefined;
    try {
      const prev = generationIdFromActiveLink(await this.root.readlink(".wpkg/previous"));
      return prev === activeId ? undefined : prev;
    } catch {
      return undefined;
    }
  }

  private async readTransitionRecord(): Promise<
    { readonly from: string; readonly to: string } | undefined
  > {
    let bytes: Uint8Array;
    try {
      bytes = (await this.root.readFile(TRANSITION_RECORD_PATH)).bytes;
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
      throw err;
    }
    try {
      const parsed = JSON.parse(dec.decode(bytes)) as Record<string, unknown> | null;
      if (!parsed || typeof parsed.from !== "string" || typeof parsed.to !== "string") {
        return undefined;
      }
      assertValidGenerationId(parsed.from);
      assertValidGenerationId(parsed.to);
      return { from: parsed.from, to: parsed.to };
    } catch {
      return undefined;
    }
  }

  /** Read and parse `manifest.json` from a published generation directory. */
  async readGenerationManifest(
    generationId: string,
  ): Promise<{ readonly manifest: GenerationManifest; readonly manifestDigest: string }> {
    assertValidGenerationId(generationId);
    const { bytes } = await this.root.readFile(`.wpkg/generations/${generationId}/manifest.json`);
    return {
      manifest: parseGenerationManifest(bytes),
      manifestDigest: sha256Hex(bytes),
    };
  }

  /**
   * Prepare and durably publish an immutable sealed generation at `.wpkg/generations/<id>`,
   * deduplicating and hardlinking identical sealed store payloads without touching `.wpkg/active`.
   */
  prepareGeneration(spec: PackageGenerationSpec): Promise<PreparedGeneration> {
    return this.withPackageLock(() => this.prepareGenerationLocked(spec));
  }

  /**
   * Atomically activate a prepared sealed generation via `replaceSymlink` CAS on `.wpkg/active`
   * and ensure `/usr` + `/bin` entrypoints resolve through `.wpkg/active`.
   */
  activateGeneration(
    generationId: string,
    options?: {
      readonly expectedActiveGenerationId?: string;
      readonly expectedActiveVersion?: EntryVersion;
      readonly operation?: string;
    },
  ): Promise<ActivatedGeneration> {
    return this.withPackageLock(() => this.activateGenerationLocked(generationId, options));
  }

  /** Atomically roll `.wpkg/active` back to a retained sealed generation. */
  rollbackGeneration(
    targetGenerationId: string,
    options?: { readonly expectedActiveGenerationId?: string; readonly operation?: string },
  ): Promise<ActivatedGeneration> {
    return this.activateGeneration(targetGenerationId, options);
  }

  /**
   * Retire unused sealed generations via `unpublishTree` (preserving active + newest rollback
   * generations + pinned IDs) and conditionally unlink unreferenced `nlink === 1` store objects.
   */
  gcGenerations(options?: {
    readonly retainRollbackCount?: number;
    readonly pinnedGenerationIds?: readonly string[];
    readonly operationPrefix?: string;
  }): Promise<GenerationGcResult> {
    return this.withPackageLock(() => this.gcGenerationsLocked(options));
  }

  /** Verify that a generation directory is sealed and every declared file/symlink matches its digest. */
  async verifyGenerationClosure(generationId: string): Promise<ClosureVerificationResult> {
    assertValidGenerationId(generationId);
    const wpkgStat = await statOrUndefined(this.root, ".wpkg", false);
    const gensStat = await statOrUndefined(this.root, ".wpkg/generations", false);
    const genPath = `.wpkg/generations/${generationId}`;
    const genStat = await statOrUndefined(this.root, genPath, false);
    if (
      wpkgStat?.kind !== "directory" ||
      gensStat?.kind !== "directory" ||
      genStat?.kind !== "directory"
    ) {
      return { valid: false, generationId, reasons: ["generation-directory-missing"] };
    }
    const reasons: string[] = [];
    if (!genStat.treeSealed) reasons.push("generation-not-tree-sealed");

    const manifestPath = `${genPath}/manifest.json`;
    const manifestStat = await statOrUndefined(this.root, manifestPath, false);
    if (!manifestStat || manifestStat.kind !== "file" || !manifestStat.inodeSealed) {
      return {
        valid: false,
        generationId,
        reasons: reasons.concat("manifest-unsealed-or-missing"),
      };
    }

    let manifest: GenerationManifest;
    let manifestDigest: string;
    try {
      const loaded = await this.readGenerationManifest(generationId);
      manifest = loaded.manifest;
      manifestDigest = loaded.manifestDigest;
    } catch {
      return { valid: false, generationId, reasons: reasons.concat("manifest-invalid-or-missing") };
    }

    if (manifest.generationId !== generationId) {
      reasons.push("manifest-generation-id-mismatch");
    }
    const expectedClosure = computeClosureDigest(manifest.files, manifest.symlinks);
    if (manifest.closureDigest !== expectedClosure) {
      reasons.push("manifest-closure-digest-mismatch");
    }

    await this.verifyManifestEntries(genPath, manifest, reasons);
    return {
      valid: reasons.length === 0,
      generationId,
      manifest,
      manifestDigest,
      reasons,
    };
  }

  private async verifySealedAncestors(
    genPath: string,
    relPath: string,
    verifiedDirs: Set<string>,
    reasons: string[],
  ): Promise<boolean> {
    const parts = relPath.split("/");
    let cur = genPath;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = `${cur}/${parts[i]!}`;
      if (verifiedDirs.has(cur)) continue;
      const st = await statOrUndefined(this.root, cur, false);
      if (!st || st.kind !== "directory" || !st.treeSealed) {
        reasons.push(`unconfined-ancestor:${relPath}`);
        return false;
      }
      verifiedDirs.add(cur);
    }
    return true;
  }

  private async verifyManifestEntries(
    genPath: string,
    manifest: GenerationManifest,
    reasons: string[],
  ): Promise<void> {
    const verifiedDirs = new Set<string>([genPath]);
    for (const file of manifest.files) {
      if (!(await this.verifySealedAncestors(genPath, file.path, verifiedDirs, reasons))) continue;
      await this.verifySingleManifestFile(`${genPath}/${file.path}`, file, reasons);
    }
    for (const sym of manifest.symlinks) {
      if (!(await this.verifySealedAncestors(genPath, sym.path, verifiedDirs, reasons))) continue;
      await this.verifySingleManifestSymlink(genPath, sym, reasons);
    }
  }

  private async verifySingleManifestFile(
    fullPath: string,
    file: GenerationManifestFile,
    reasons: string[],
  ): Promise<void> {
    const st = await statOrUndefined(this.root, fullPath, false);
    if (!st || st.kind !== "file") {
      reasons.push(`missing-file:${file.path}`);
      return;
    }
    if (!st.inodeSealed) reasons.push(`unsealed-file:${file.path}`);
    if (st.uid !== 0 || st.gid !== 0) reasons.push(`ownership-mismatch:${file.path}`);
    if ((st.mode & 0o7777) !== (file.mode & 0o7777)) {
      reasons.push(`mode-mismatch:${file.path}`);
    }
    if (st.size !== BigInt(file.size)) {
      reasons.push(`size-mismatch:${file.path}`);
      return;
    }
    if ((await hashFileBounded(this.root, fullPath)) !== file.sha256) {
      reasons.push(`digest-mismatch:${file.path}`);
    }
  }

  private async verifySingleManifestSymlink(
    genPath: string,
    sym: PackageSymlinkSpec,
    reasons: string[],
  ): Promise<void> {
    const fullPath = `${genPath}/${sym.path}`;
    const st = await statOrUndefined(this.root, fullPath, false);
    if (!st || st.kind !== "symlink") {
      reasons.push(`missing-symlink:${sym.path}`);
      return;
    }
    if (!st.inodeSealed) reasons.push(`unsealed-symlink:${sym.path}`);
    const actual = dec.decode(await this.root.readlink(fullPath));
    if (actual !== sym.target) {
      reasons.push(`symlink-target-mismatch:${sym.path}`);
      return;
    }
    await this.verifySymlinkResolutionInPublishedTree(genPath, sym, reasons);
  }

  private async verifySymlinkResolutionInPublishedTree(
    genPath: string,
    sym: PackageSymlinkSpec,
    reasons: string[],
  ): Promise<void> {
    const genPrefix = parseBytePath(encodeBytePath(genPath)).components;
    const resolved = Array.from(parseBytePath(encodeBytePath(sym.path)).components.slice(0, -1));
    let parsedInitial: ReturnType<typeof parseBytePath>;
    try {
      parsedInitial = parseBytePath(encodeBytePath(sym.target));
    } catch {
      reasons.push(`symlink-invalid-target:${sym.path}`);
      return;
    }
    if (parsedInitial.absolute) {
      reasons.push(`symlink-escapes-generation:${sym.path}`);
      return;
    }
    const remaining = Array.from(parsedInitial.components);
    const expansions = { count: 1 };
    while (remaining.length > 0) {
      const keepGoing = await this.stepPublishedSymlinkResolution(
        genPrefix,
        sym.path,
        resolved,
        remaining,
        expansions,
        reasons,
      );
      if (!keepGoing) return;
    }
  }

  private async stepPublishedSymlinkResolution(
    genPrefix: readonly Uint8Array[],
    linkPath: string,
    resolved: Uint8Array[],
    remaining: Uint8Array[],
    expansions: { count: number },
    reasons: string[],
  ): Promise<boolean> {
    const seg = remaining.shift()!;
    if (seg.byteLength === 0 || isDot(seg)) return true;
    if (isDotDot(seg)) {
      if (resolved.length === 0) {
        reasons.push(`symlink-escapes-generation:${linkPath}`);
        return false;
      }
      resolved.pop();
      return true;
    }
    resolved.push(seg);
    const candidateBytes = joinPathComponents(genPrefix.concat(resolved), false);
    const st = await statOrUndefined(this.root, candidateBytes, false);
    if (!st) return false;
    if (st.kind === "symlink") {
      return this.expandPublishedSymlinkTarget(
        candidateBytes,
        linkPath,
        resolved,
        remaining,
        expansions,
        reasons,
      );
    }
    if (st.kind !== "directory") return remaining.length === 0;
    if (!st.treeSealed) {
      reasons.push(`unconfined-ancestor:${linkPath}`);
      return false;
    }
    return true;
  }

  private async expandPublishedSymlinkTarget(
    candidateBytes: Uint8Array,
    linkPath: string,
    resolved: Uint8Array[],
    remaining: Uint8Array[],
    expansions: { count: number },
    reasons: string[],
  ): Promise<boolean> {
    expansions.count++;
    if (expansions.count > MAX_SYMLINK_EXPANSIONS) {
      reasons.push(`symlink-loop:${linkPath}`);
      return false;
    }
    const rawTarget = await this.root.readlink(candidateBytes);
    let parsedTarget: ReturnType<typeof parseBytePath>;
    try {
      parsedTarget = parseBytePath(rawTarget);
    } catch {
      reasons.push(`symlink-escapes-generation:${linkPath}`);
      return false;
    }
    if (parsedTarget.absolute) {
      reasons.push(`symlink-escapes-generation:${linkPath}`);
      return false;
    }
    resolved.pop();
    remaining.unshift(...parsedTarget.components);
    return true;
  }

  private async prepareGenerationLocked(spec: PackageGenerationSpec): Promise<PreparedGeneration> {
    assertValidGenerationId(spec.generationId);
    const opPrefix = spec.operationPrefix ?? `wpkg-prep-${spec.generationId}`;
    const leafPaths = new Set<string>();
    const dirPrefixes = new Set<string>();
    const normalizedFiles: {
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly mode: number;
      readonly uid: number;
      readonly gid: number;
    }[] = [];
    for (let i = 0; i < spec.files.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(spec.files, i)) {
        throw new VfsErrnoError(Errno.EINVAL, `Sparse hole in files array at index ${i}`);
      }
      const file = spec.files[i]!;
      const path = normalizeGenerationRelativePath(file.path);
      const mode = assertValidMode(file.mode);
      assertRootOwnership(file.uid, file.gid);
      registerPathWithoutConflicts(path, leafPaths, dirPrefixes);
      normalizedFiles.push({ path, bytes: file.bytes, mode, uid: 0, gid: 0 });
    }
    normalizedFiles.sort((a, b) => compareStrings(a.path, b.path));

    const rawSymlinks = spec.symlinks ?? [];
    const normalizedSymlinks: PackageSymlinkSpec[] = [];
    for (let i = 0; i < rawSymlinks.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(rawSymlinks, i)) {
        throw new VfsErrnoError(Errno.EINVAL, `Sparse hole in symlinks array at index ${i}`);
      }
      const sym = rawSymlinks[i]!;
      const path = normalizeGenerationRelativePath(sym.path);
      assertValidSymlinkTargetInGeneration(path, sym.target);
      registerPathWithoutConflicts(path, leafPaths, dirPrefixes);
      normalizedSymlinks.push({ path, target: sym.target });
    }
    normalizedSymlinks.sort((a, b) => compareStrings(a.path, b.path));
    assertSymlinkClosureWithinGeneration(normalizedSymlinks, dirPrefixes);

    const validatedPackages: { readonly name: string; readonly version: string }[] = [];
    for (let i = 0; i < spec.packages.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(spec.packages, i)) {
        throw new VfsErrnoError(Errno.EINVAL, `Sparse hole in packages array at index ${i}`);
      }
      validatedPackages.push(parseManifestPackage(spec.packages[i]));
    }
    validatedPackages.sort(comparePackageSpecs);
    const createdAt = spec.createdAt ?? Date.now();
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid generation createdAt (${String(createdAt)})`);
    }

    const manifestFiles: GenerationManifestFile[] = [];
    let reusedStoreObjects = 0;
    let createdStoreObjects = 0;
    for (const file of normalizedFiles) {
      const digest = sha256Hex(file.bytes);
      const objectId = computeStoreObjectId(digest, file.mode, file.uid, file.gid);
      const created = await this.ensureSealedStoreObject(
        objectId,
        file.bytes,
        file.mode,
        digest,
        opPrefix,
      );
      if (created) createdStoreObjects++;
      else reusedStoreObjects++;
      manifestFiles.push({
        path: file.path,
        objectId,
        sha256: digest,
        mode: file.mode,
        size: file.bytes.byteLength,
      });
    }

    const manifest: GenerationManifest = {
      schema: 1,
      generationId: spec.generationId,
      createdAt,
      packages: validatedPackages,
      files: manifestFiles,
      symlinks: normalizedSymlinks,
      closureDigest: computeClosureDigest(manifestFiles, normalizedSymlinks),
    };
    const manifestBytes = enc.encode(JSON.stringify(manifest, null, 2));
    const manifestDigest = sha256Hex(manifestBytes);

    const treeStage = await this.root.stageTree();
    let sealedTree: Awaited<ReturnType<typeof treeStage.seal>> | undefined;
    try {
      for (const file of manifestFiles) {
        await ensureParentDirs(treeStage.root, file.path);
        await treeStage.root.linkFrom(this.root, `.wpkg/store/${file.objectId}`, file.path);
      }
      for (const sym of normalizedSymlinks) {
        await ensureParentDirs(treeStage.root, sym.path);
        await treeStage.root.symlink(sym.target, sym.path);
      }
      const mf = await treeStage.root.open("manifest.json", {
        access: "write",
        create: true,
        exclusive: true,
        mode: 0o644,
      });
      try {
        await mf.write(manifestBytes);
      } finally {
        await mf.close();
      }
      sealedTree = await treeStage.seal();
      const destPath = `.wpkg/generations/${spec.generationId}`;
      const publication = await this.root.publishTree(destPath, sealedTree, {
        exclusive: true,
        durability: this.durability,
        operation: this.nextOpId(`${opPrefix}-tree`),
      });
      return {
        generationId: spec.generationId,
        path: destPath,
        manifest,
        manifestDigest,
        publication,
        reusedStoreObjects,
        createdStoreObjects,
      };
    } catch (err) {
      if (sealedTree) await sealedTree.release().catch(() => {});
      else await treeStage.abort().catch(() => {});
      throw err;
    }
  }

  private async ensureSealedStoreObject(
    objectId: string,
    bytes: Uint8Array,
    mode: number,
    expectedDigest: string,
    opPrefix: string,
  ): Promise<boolean> {
    const storePath = `.wpkg/store/${objectId}`;
    const existing = await statOrUndefined(this.root, storePath, false);
    if (existing) {
      await this.assertValidExistingStoreObject(
        storePath,
        existing,
        bytes.byteLength,
        mode,
        expectedDigest,
      );
      return false;
    }

    const stage = await this.root.stageFile({ mode });
    let published = false;
    try {
      await writeChunkedToStage(stage, bytes);
      await stage.finish();
      await stage.seal();
      await this.root.replaceFile(storePath, stage, {
        exclusive: true,
        durability: this.durability,
        operation: this.nextOpId(`${opPrefix}-obj`),
      });
      published = true;
      return true;
    } catch (err) {
      if (!published) await stage.abort().catch(() => {});
      if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) {
        const raced = await this.root.stat(storePath, { follow: false });
        await this.assertValidExistingStoreObject(
          storePath,
          raced,
          bytes.byteLength,
          mode,
          expectedDigest,
        );
        return false;
      }
      throw err;
    }
  }

  private async assertValidExistingStoreObject(
    storePath: string,
    stat: Awaited<ReturnType<RootedFilesystem["stat"]>>,
    expectedSize: number,
    expectedMode: number,
    expectedDigest: string,
  ): Promise<void> {
    if (stat.kind !== "file" || !stat.inodeSealed) {
      throw new VfsErrnoError(
        Errno.EPERM,
        `Existing store entry '${storePath}' is not a sealed file`,
      );
    }
    if (
      stat.uid !== 0 ||
      stat.gid !== 0 ||
      (stat.mode & 0o7777) !== (expectedMode & 0o7777) ||
      stat.size !== BigInt(expectedSize)
    ) {
      throw new VfsErrnoError(Errno.EIO, `Existing store entry '${storePath}' metadata mismatch`);
    }
    if ((await hashFileBounded(this.root, storePath)) !== expectedDigest) {
      throw new VfsErrnoError(Errno.EIO, `Existing store entry '${storePath}' digest mismatch`);
    }
  }

  private async activateGenerationLocked(
    generationId: string,
    options?: {
      readonly expectedActiveGenerationId?: string;
      readonly expectedActiveVersion?: EntryVersion;
      readonly operation?: string;
    },
  ): Promise<ActivatedGeneration> {
    const verified = await this.verifyGenerationClosure(generationId);
    if (!verified.valid || !verified.manifest || !verified.manifestDigest) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Cannot activate invalid generation '${generationId}': ${verified.reasons.join(", ")}`,
      );
    }

    const activeStat = await statOrUndefined(this.root, ".wpkg/active", false);
    let previousGenerationId: string | undefined;
    if (activeStat) {
      if (activeStat.kind !== "symlink") {
        throw new VfsErrnoError(Errno.EINVAL, ".wpkg/active is not a symlink");
      }
      previousGenerationId = generationIdFromActiveLink(await this.root.readlink(".wpkg/active"));
    }
    if (
      options?.expectedActiveGenerationId !== undefined &&
      previousGenerationId !== options.expectedActiveGenerationId
    ) {
      throw new VfsErrnoError(
        Errno.ESTALE,
        `Active generation mismatch: expected '${options.expectedActiveGenerationId}', got '${previousGenerationId ?? "none"}'`,
      );
    }

    // Validate caller-provided expectedActiveVersion BEFORE mutating any durable state.
    assertExpectedActiveVersion(activeStat, options?.expectedActiveVersion);

    // Validate and establish stable generation-agnostic entrypoints BEFORE switching `.wpkg/active`
    // so an incompatible existing `/bin` or `/usr` directory fails before any durable CAS commit.
    if (this.manageEntrypointSymlinks) {
      await this.ensureEntrypointSymlink("usr", ".wpkg/active/usr");
      await this.ensureEntrypointSymlink("bin", ".wpkg/active/bin");
    }

    const switchFrom =
      previousGenerationId !== undefined && previousGenerationId !== generationId
        ? previousGenerationId
        : undefined;
    if (switchFrom !== undefined) {
      await this.preparePendingTransition(switchFrom, generationId);
    }

    const expectedVersion = options?.expectedActiveVersion ?? activeStat?.version;
    const opId = options?.operation ?? this.nextOpId("wpkg-activate");
    const target = `generations/${generationId}`;
    const publication = expectedVersion
      ? await this.root.replaceSymlink(".wpkg/active", target, {
          ifVersion: expectedVersion,
          durability: this.durability,
          operation: opId,
        })
      : await this.root.replaceSymlink(".wpkg/active", target, {
          exclusive: true,
          durability: this.durability,
          operation: opId,
        });

    if (switchFrom !== undefined) {
      await this.recordPreviousGeneration(switchFrom);
    }

    const durableReceipt = publication.durability === "durable" ? publication.receipt : undefined;
    return {
      generationId,
      previousGenerationId,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      publication,
      durableReceipt,
    };
  }

  private async preparePendingTransition(switchFrom: string, generationId: string): Promise<void> {
    // Flush any previously committed transition (`pending.to === switchFrom`) into `.wpkg/previous`
    // before writing the new transition record so a crash or failed CAS cannot lose that predecessor.
    const pending = await this.readTransitionRecord();
    if (pending && pending.to === switchFrom && pending.from !== switchFrom) {
      await this.recordPreviousGeneration(pending.from);
    }
    await this.writeTransitionRecord(switchFrom, generationId);
  }

  private async writeTransitionRecord(from: string, to: string): Promise<void> {
    const payload = enc.encode(JSON.stringify({ from, to }));
    const stage = await this.root.stageFile({ mode: 0o644 });
    let published = false;
    try {
      await stage.write(payload);
      await stage.finish();
      await this.root.replaceFile(TRANSITION_RECORD_PATH, stage, {
        durability: this.durability,
        operation: this.nextOpId("wpkg-transition"),
      });
      published = true;
    } finally {
      if (!published) await stage.abort().catch(() => {});
    }
  }

  private async recordPreviousGeneration(previousGenerationId: string): Promise<void> {
    const prevTarget = `generations/${previousGenerationId}`;
    const existing = await statOrUndefined(this.root, ".wpkg/previous", false);
    if (existing) {
      if (existing.kind !== "symlink") {
        throw new VfsErrnoError(Errno.EINVAL, ".wpkg/previous is not a symlink");
      }
      await this.root.replaceSymlink(".wpkg/previous", prevTarget, {
        ifVersion: existing.version,
        durability: this.durability,
        operation: this.nextOpId(`wpkg-prev-${previousGenerationId}`),
      });
      return;
    }
    await this.root.replaceSymlink(".wpkg/previous", prevTarget, {
      exclusive: true,
      durability: this.durability,
      operation: this.nextOpId(`wpkg-prev-${previousGenerationId}`),
    });
  }

  private async ensureEntrypointSymlink(name: string, target: string): Promise<void> {
    const existing = await statOrUndefined(this.root, name, false);
    if (existing) {
      if (existing.kind !== "symlink") {
        throw new VfsErrnoError(Errno.EEXIST, `Entrypoint '${name}' exists and is not a symlink`);
      }
      const actual = dec.decode(await this.root.readlink(name));
      if (actual === target) return;
      await this.root.replaceSymlink(name, target, {
        ifVersion: existing.version,
        durability: this.durability,
        operation: this.nextOpId(`wpkg-entry-${name}`),
      });
      return;
    }
    await this.root.replaceSymlink(name, target, {
      exclusive: true,
      durability: this.durability,
      operation: this.nextOpId(`wpkg-entry-${name}`),
    });
  }

  private async gcGenerationsLocked(options?: {
    readonly retainRollbackCount?: number;
    readonly pinnedGenerationIds?: readonly string[];
    readonly operationPrefix?: string;
  }): Promise<GenerationGcResult> {
    const retainCount = Math.max(0, Math.floor(options?.retainRollbackCount ?? 1));
    const opPrefix = options?.operationPrefix ?? "wpkg-gc";
    const activeId = await this.getActiveGenerationId();
    const previousId = await this.getPreviousGenerationIdLocked();
    const keepSet = new Set<string>(options?.pinnedGenerationIds ?? []);
    if (activeId) keepSet.add(activeId);

    const allGenIds = await listDirNames(this.root, ".wpkg/generations");
    const allGenSet = new Set(allGenIds);
    let remainingRollbackSlots = retainCount;
    if (
      remainingRollbackSlots > 0 &&
      previousId &&
      allGenSet.has(previousId) &&
      !keepSet.has(previousId)
    ) {
      keepSet.add(previousId);
      remainingRollbackSlots--;
    }

    const candidates: { readonly id: string; readonly createdAt: number }[] = [];
    for (const id of allGenIds) {
      if (keepSet.has(id)) continue;
      const createdAt = await this.readCreatedAtOrZero(id);
      candidates.push({ id, createdAt });
    }
    candidates.sort(compareCandidatesDesc);
    for (const item of candidates.slice(0, remainingRollbackSlots)) {
      keepSet.add(item.id);
    }

    const retiredGenerations: string[] = [];
    for (const id of allGenIds) {
      if (keepSet.has(id)) continue;
      const genPath = `.wpkg/generations/${id}`;
      const st = await statOrUndefined(this.root, genPath, false);
      if (!st || st.kind !== "directory" || !st.treeSealed) continue;
      await this.root.unpublishTree(genPath, {
        durability: "durable",
        ifVersion: st.version,
        operation: this.nextOpId(`${opPrefix}-retire-${id}`),
      });
      retiredGenerations.push(id);
    }

    const deletedStoreObjects: string[] = [];
    const storeNames = await listDirNames(this.root, ".wpkg/store");
    for (const objId of storeNames) {
      const storePath = `.wpkg/store/${objId}`;
      const st = await statOrUndefined(this.root, storePath, false);
      if (!st || st.kind !== "file" || st.nlink > 1n) continue;
      await this.unlinkStoreEntryIfUnchanged(storePath, st.version, objId, deletedStoreObjects);
    }

    return {
      activeGenerationId: activeId,
      retainedGenerations: allGenIds.filter((id) => keepSet.has(id)),
      retiredGenerations,
      deletedStoreObjects,
    };
  }

  private async readCreatedAtOrZero(generationId: string): Promise<number> {
    try {
      const { manifest } = await this.readGenerationManifest(generationId);
      return manifest.createdAt;
    } catch {
      return 0;
    }
  }

  private async unlinkStoreEntryIfUnchanged(
    storePath: string,
    version: EntryVersion,
    objId: string,
    deletedStoreObjects: string[],
  ): Promise<void> {
    try {
      await this.root.unlink(storePath, { ifVersion: version });
      deletedStoreObjects.push(objId);
    } catch (err) {
      if (isVfsErrnoError(err) && (err.errno === Errno.ESTALE || err.errno === Errno.ENOENT)) {
        return;
      }
      throw err;
    }
  }
}
