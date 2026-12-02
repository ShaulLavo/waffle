import { Sha256Hasher } from "../diskfs/crc32.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { Publication, RootedFilesystem } from "../public/types.js";
import type { WpkgGenerationManager } from "./generations.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const OFFLINE_RECEIPT_PATH = ".wpkg/offline-receipt.json";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GENERATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const VALID_ROLES = new Set<OfflineAssetDescriptor["role"]>([
  "shell",
  "runtime",
  "worker",
  "wasm",
  "asset",
]);
const MANDATORY_ROLES: readonly OfflineAssetDescriptor["role"][] = ["shell", "runtime", "worker"];

export interface OfflineAssetDescriptor {
  readonly url: string;
  readonly role: "shell" | "runtime" | "worker" | "wasm" | "asset";
  readonly sha256: string;
  readonly size: number;
}

export interface OfflineAssetStore {
  /** Read raw bytes of a cached service-worker / runtime asset by URL, or `undefined` if missing. */
  readAsset(url: string): Promise<Uint8Array | undefined>;
}

export interface OfflineReadyReceipt {
  readonly schema: 1;
  readonly buildId: string;
  readonly abi: string;
  readonly generationId: string;
  readonly manifestDigest: string;
  readonly closureDigest: string;
  readonly assets: readonly OfflineAssetDescriptor[];
  readonly assetClosureDigest: string;
  readonly receiptDigest: string;
  readonly crossOriginIsolated: boolean;
  readonly coopCoepVerified: boolean;
  readonly storagePersisted: boolean | undefined;
  readonly persistRequested: boolean | undefined;
  readonly durableCommitSequence: string | undefined;
  readonly recordedAt: number;
}

export interface PrepareOfflineReceiptOptions {
  readonly root: RootedFilesystem;
  readonly manager: WpkgGenerationManager;
  readonly assetStore: OfflineAssetStore;
  readonly assets: readonly {
    readonly url: string;
    readonly role: OfflineAssetDescriptor["role"];
    readonly expectedSha256?: string;
  }[];
  readonly buildId: string;
  readonly abi: string;
  readonly crossOriginIsolated: boolean;
  readonly coopCoepVerified?: boolean;
  /** Advisory browser storage-persistence result (recorded separately from VFS durability). */
  readonly storagePersisted?: boolean;
  readonly persistRequested?: boolean;
  readonly durableCommitSequence?: bigint;
  /** Offline-ready receipts require durable publication (default and only accepted value: `"durable"`). */
  readonly durability?: "durable";
  readonly operation?: string;
}

export interface OfflineVerificationResult {
  readonly ready: boolean;
  readonly missingState: boolean;
  readonly receipt?: OfflineReadyReceipt;
  readonly reasons: readonly string[];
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

function compareAssets(a: OfflineAssetDescriptor, b: OfflineAssetDescriptor): number {
  if (a.url < b.url) return -1;
  if (a.url > b.url) return 1;
  return 0;
}

function computeAssetClosureDigest(assets: readonly OfflineAssetDescriptor[]): string {
  const canonical = JSON.stringify(assets.map((a) => [a.url, a.role, a.sha256, a.size]));
  return sha256Hex(enc.encode(canonical));
}

function computeReceiptDigest(receipt: Omit<OfflineReadyReceipt, "receiptDigest">): string {
  const canonical = JSON.stringify({
    schema: receipt.schema,
    buildId: receipt.buildId,
    abi: receipt.abi,
    generationId: receipt.generationId,
    manifestDigest: receipt.manifestDigest,
    closureDigest: receipt.closureDigest,
    assetClosureDigest: receipt.assetClosureDigest,
    crossOriginIsolated: receipt.crossOriginIsolated,
    coopCoepVerified: receipt.coopCoepVerified,
    durableCommitSequence: receipt.durableCommitSequence ?? null,
  });
  return sha256Hex(enc.encode(canonical));
}

function parseOfflineAssetDescriptor(
  raw: unknown,
  seenUrls: Set<string>,
): OfflineAssetDescriptor | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.url !== "string" ||
    rec.url.length === 0 ||
    typeof rec.role !== "string" ||
    !VALID_ROLES.has(rec.role as OfflineAssetDescriptor["role"]) ||
    typeof rec.sha256 !== "string" ||
    !SHA256_HEX_RE.test(rec.sha256) ||
    typeof rec.size !== "number" ||
    !Number.isSafeInteger(rec.size) ||
    rec.size < 0
  ) {
    return undefined;
  }
  if (seenUrls.has(rec.url)) return undefined;
  seenUrls.add(rec.url);
  return {
    url: rec.url,
    role: rec.role as OfflineAssetDescriptor["role"],
    sha256: rec.sha256,
    size: rec.size,
  };
}

function findMissingMandatoryRoles(
  assets: readonly OfflineAssetDescriptor[],
): OfflineAssetDescriptor["role"][] {
  const present = new Set(assets.map((a) => a.role));
  return MANDATORY_ROLES.filter((role) => !present.has(role));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isSha256Hex(v: unknown): v is string {
  return typeof v === "string" && SHA256_HEX_RE.test(v);
}

function isValidReceiptHeader(parsed: Record<string, unknown>): boolean {
  if (parsed.schema !== 1 || !Array.isArray(parsed.assets)) return false;
  if (!isNonEmptyString(parsed.buildId) || !isNonEmptyString(parsed.abi)) return false;
  if (
    !isNonEmptyString(parsed.generationId) ||
    !GENERATION_ID_RE.test(parsed.generationId) ||
    parsed.generationId === "." ||
    parsed.generationId === ".."
  ) {
    return false;
  }
  if (!isSha256Hex(parsed.manifestDigest) || !isSha256Hex(parsed.closureDigest)) return false;
  if (!isSha256Hex(parsed.assetClosureDigest) || !isSha256Hex(parsed.receiptDigest)) return false;
  if (typeof parsed.crossOriginIsolated !== "boolean") return false;
  if (typeof parsed.coopCoepVerified !== "boolean") return false;
  return typeof parsed.recordedAt === "number" && Number.isFinite(parsed.recordedAt);
}

function parseOfflineReceipt(bytes: Uint8Array): OfflineReadyReceipt | undefined {
  try {
    const parsed = JSON.parse(dec.decode(bytes)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || !isValidReceiptHeader(parsed)) {
      return undefined;
    }
    const seenUrls = new Set<string>();
    const assets: OfflineAssetDescriptor[] = [];
    for (const item of parsed.assets as unknown[]) {
      const desc = parseOfflineAssetDescriptor(item, seenUrls);
      if (!desc) return undefined;
      assets.push(desc);
    }
    if (
      parsed.durableCommitSequence !== undefined &&
      (typeof parsed.durableCommitSequence !== "string" ||
        !/^[0-9]+$/.test(parsed.durableCommitSequence))
    ) {
      return undefined;
    }
    return {
      schema: 1,
      buildId: parsed.buildId as string,
      abi: parsed.abi as string,
      generationId: parsed.generationId as string,
      manifestDigest: parsed.manifestDigest as string,
      closureDigest: parsed.closureDigest as string,
      assets,
      assetClosureDigest: parsed.assetClosureDigest as string,
      receiptDigest: parsed.receiptDigest as string,
      crossOriginIsolated: parsed.crossOriginIsolated as boolean,
      coopCoepVerified: parsed.coopCoepVerified as boolean,
      storagePersisted:
        typeof parsed.storagePersisted === "boolean" ? parsed.storagePersisted : undefined,
      persistRequested:
        typeof parsed.persistRequested === "boolean" ? parsed.persistRequested : undefined,
      durableCommitSequence: parsed.durableCommitSequence as string | undefined,
      recordedAt: parsed.recordedAt as number,
    };
  } catch {
    return undefined;
  }
}

/**
 * Verify all versioned service-worker shell/runtime/worker assets AND the active durable package
 * generation closure, then durably persist an `OfflineReadyReceipt` at `/.wpkg/offline-receipt.json`
 * (Spec §11.5).
 */
export async function prepareOfflineReadyReceipt(options: PrepareOfflineReceiptOptions): Promise<{
  readonly receipt: OfflineReadyReceipt;
  readonly publication: Publication<"durable">;
}> {
  if (!options.crossOriginIsolated || options.coopCoepVerified === false) {
    throw new VfsErrnoError(
      Errno.EPERM,
      "Offline-ready receipt requires verified cross-origin isolation (COOP/COEP)",
    );
  }
  const durability = options.durability ?? "durable";
  if (durability !== "durable") {
    throw new VfsErrnoError(Errno.EINVAL, "Offline-ready receipt requires durability: 'durable'");
  }
  if (options.buildId.length === 0 || options.abi.length === 0) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "Offline-ready receipt requires non-empty buildId and abi",
    );
  }
  const activeId = await options.manager.getActiveGenerationId();
  if (!activeId) {
    throw new VfsErrnoError(
      Errno.ENOENT,
      "Cannot issue offline receipt without an active generation",
    );
  }
  const closure = await options.manager.verifyGenerationClosure(activeId);
  if (!closure.valid || !closure.manifest || !closure.manifestDigest) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      `Active generation '${activeId}' failed closure verification: ${closure.reasons.join(", ")}`,
    );
  }

  const verifiedAssets: OfflineAssetDescriptor[] = [];
  const seenUrls = new Set<string>();
  for (const item of options.assets) {
    if (typeof item.url !== "string" || item.url.length === 0 || !VALID_ROLES.has(item.role)) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid offline asset descriptor '${item.url}'`);
    }
    if (seenUrls.has(item.url)) {
      throw new VfsErrnoError(Errno.EINVAL, `Duplicate offline asset URL '${item.url}'`);
    }
    seenUrls.add(item.url);
    const bytes = await options.assetStore.readAsset(item.url);
    if (!bytes) {
      throw new VfsErrnoError(Errno.ENOENT, `Missing offline asset '${item.url}'`);
    }
    const digest = sha256Hex(bytes);
    if (item.expectedSha256 && digest !== item.expectedSha256.toLowerCase()) {
      throw new VfsErrnoError(Errno.EIO, `Digest mismatch for offline asset '${item.url}'`);
    }
    verifiedAssets.push({
      url: item.url,
      role: item.role,
      sha256: digest,
      size: bytes.byteLength,
    });
  }
  const missingRoles = findMissingMandatoryRoles(verifiedAssets);
  if (missingRoles.length > 0) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      `Offline asset closure missing mandatory roles: ${missingRoles.join(", ")}`,
    );
  }
  verifiedAssets.sort(compareAssets);

  const assetClosureDigest = computeAssetClosureDigest(verifiedAssets);
  const body: Omit<OfflineReadyReceipt, "receiptDigest"> = {
    schema: 1,
    buildId: options.buildId,
    abi: options.abi,
    generationId: activeId,
    manifestDigest: closure.manifestDigest,
    closureDigest: closure.manifest.closureDigest,
    assets: verifiedAssets,
    assetClosureDigest,
    crossOriginIsolated: true,
    coopCoepVerified: true,
    storagePersisted: options.storagePersisted,
    persistRequested: options.persistRequested,
    durableCommitSequence:
      options.durableCommitSequence !== undefined
        ? options.durableCommitSequence.toString()
        : undefined,
    recordedAt: Date.now(),
  };
  const receipt: OfflineReadyReceipt = {
    ...body,
    receiptDigest: computeReceiptDigest(body),
  };

  const payload = enc.encode(JSON.stringify(receipt, null, 2));
  const stage = await options.root.stageFile({ mode: 0o644 });
  let published = false;
  try {
    await stage.write(payload);
    await stage.finish();
    const opId = options.operation ?? `wpkg-offline-${crypto.randomUUID()}`;
    const publication = await options.root.replaceFile(OFFLINE_RECEIPT_PATH, stage, {
      durability: "durable",
      operation: opId,
    });
    published = true;
    return { receipt, publication };
  } finally {
    if (!published) await stage.abort().catch(() => {});
  }
}

/**
 * Re-verify an offline-ready workspace after close/reopen with networking disabled (Spec §11.5).
 * Distinguishes origin eviction / missing state (`missingState: true`) from asset or closure
 * invalidation so callers recover cleanly without misclassifying eviction as disk corruption.
 */
export async function verifyOfflineReady(options: {
  readonly root: RootedFilesystem;
  readonly manager: WpkgGenerationManager;
  readonly assetStore: OfflineAssetStore;
  readonly expectedBuildId: string;
  readonly expectedAbi: string;
  readonly crossOriginIsolated: boolean;
}): Promise<OfflineVerificationResult> {
  const reasons: string[] = [];
  if (!options.crossOriginIsolated) {
    reasons.push("cross-origin-isolation-lost");
  }

  let receiptBytes: Uint8Array;
  try {
    receiptBytes = (await options.root.readFile(OFFLINE_RECEIPT_PATH)).bytes;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
      return {
        ready: false,
        missingState: true,
        reasons: reasons.concat("offline-receipt-missing"),
      };
    }
    throw err;
  }

  const receipt = parseOfflineReceipt(receiptBytes);
  if (!receipt) {
    return {
      ready: false,
      missingState: false,
      reasons: reasons.concat("offline-receipt-malformed"),
    };
  }

  if (!receipt.crossOriginIsolated || !receipt.coopCoepVerified) {
    reasons.push("receipt-isolation-not-verified");
  }
  const missingRoles = findMissingMandatoryRoles(receipt.assets);
  for (const role of missingRoles) {
    reasons.push(`missing-mandatory-asset-role:${role}`);
  }
  const expectedAssetDigest = computeAssetClosureDigest(receipt.assets);
  if (receipt.assetClosureDigest !== expectedAssetDigest) {
    reasons.push("asset-closure-digest-mismatch");
  }
  const { receiptDigest, ...unsigned } = receipt;
  if (receiptDigest !== computeReceiptDigest(unsigned)) {
    reasons.push("receipt-digest-mismatch");
  }
  if (receipt.buildId !== options.expectedBuildId) {
    reasons.push("build-id-changed");
  }
  if (receipt.abi !== options.expectedAbi) {
    reasons.push("abi-changed");
  }

  for (const asset of receipt.assets) {
    const bytes = await options.assetStore.readAsset(asset.url);
    if (!bytes) {
      reasons.push(`missing-asset:${asset.url}`);
      continue;
    }
    if (bytes.byteLength !== asset.size || sha256Hex(bytes) !== asset.sha256) {
      reasons.push(`asset-digest-mismatch:${asset.url}`);
    }
  }

  const activeId = await options.manager.getActiveGenerationId();
  if (!activeId) {
    // Receipt survived on disk, so this is an invalidated workspace rather than origin eviction.
    return {
      ready: false,
      missingState: false,
      receipt,
      reasons: reasons.concat("active-generation-missing"),
    };
  }
  if (activeId !== receipt.generationId) {
    reasons.push("active-generation-changed");
  }
  const closure = await options.manager.verifyGenerationClosure(receipt.generationId);
  if (!closure.valid || !closure.manifest || !closure.manifestDigest) {
    for (const reason of closure.reasons) reasons.push(`generation:${reason}`);
  }
  if (closure.valid && closure.manifestDigest !== receipt.manifestDigest) {
    reasons.push("manifest-digest-mismatch");
  }
  if (closure.valid && closure.manifest?.closureDigest !== receipt.closureDigest) {
    reasons.push("closure-digest-mismatch");
  }

  return {
    ready: reasons.length === 0,
    missingState: false,
    receipt,
    reasons,
  };
}
