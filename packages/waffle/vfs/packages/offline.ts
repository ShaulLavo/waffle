import { Sha256Hasher } from "../diskfs/crc32.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { Durability, Publication, RootedFilesystem } from "../public/types.js";
import type { WpkgGenerationManager } from "./generations.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const OFFLINE_RECEIPT_PATH = ".wpkg/offline-receipt.json";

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
  readonly storagePersisted?: boolean;
  readonly persistRequested?: boolean;
  readonly durableCommitSequence?: bigint;
  readonly durability?: Durability;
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
  });
  return sha256Hex(enc.encode(canonical));
}

function parseOfflineReceipt(bytes: Uint8Array): OfflineReadyReceipt | undefined {
  try {
    const parsed = JSON.parse(dec.decode(bytes)) as Partial<OfflineReadyReceipt>;
    if (
      !parsed ||
      parsed.schema !== 1 ||
      typeof parsed.buildId !== "string" ||
      typeof parsed.abi !== "string" ||
      typeof parsed.generationId !== "string" ||
      typeof parsed.manifestDigest !== "string" ||
      typeof parsed.closureDigest !== "string" ||
      !Array.isArray(parsed.assets) ||
      typeof parsed.assetClosureDigest !== "string" ||
      typeof parsed.receiptDigest !== "string"
    ) {
      return undefined;
    }
    return parsed as OfflineReadyReceipt;
  } catch {
    return undefined;
  }
}

/**
 * Verify all versioned service-worker shell/runtime/worker assets AND the active durable package
 * generation closure, then persist an immutable `OfflineReadyReceipt` at `/.wpkg/offline-receipt.json`
 * (Spec §11.5).
 */
export async function prepareOfflineReadyReceipt(options: PrepareOfflineReceiptOptions): Promise<{
  readonly receipt: OfflineReadyReceipt;
  readonly publication: Publication<Durability>;
}> {
  if (!options.crossOriginIsolated) {
    throw new VfsErrnoError(
      Errno.EPERM,
      "Offline-ready receipt requires active cross-origin isolation (COOP/COEP)",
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
    crossOriginIsolated: options.crossOriginIsolated,
    coopCoepVerified: options.coopCoepVerified ?? options.crossOriginIsolated,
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
  const durability = options.durability ?? "durable";
  const stage = await options.root.stageFile({ mode: 0o644 });
  let published = false;
  try {
    await stage.write(payload);
    await stage.finish();
    const publication = await options.root.replaceFile(OFFLINE_RECEIPT_PATH, stage, {
      durability,
      operation: options.operation ?? `wpkg-offline-${activeId}-${options.buildId}`,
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
    return {
      ready: false,
      missingState: true,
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
