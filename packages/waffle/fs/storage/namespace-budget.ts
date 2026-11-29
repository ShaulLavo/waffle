/**
 * Unified format-aware namespace metadata budget policy.
 *
 * Legacy lone surrogates expand up to 3x in UTF-16 code units under canonical raw-byte
 * projection (1 surrogate -> 3 WTF-8 bytes -> 3 low-surrogate escapes). Current raw-byte
 * formats grant a bounded 3x metadata envelope without raising payload limits.
 */
const MIGRATION_METADATA_MULTIPLIER = 3;

const LEGACY_CHECKPOINT_METADATA_BYTES = 8 * 1024 * 1024;
export const LEGACY_STAGING_METADATA_BYTES = 1024 * 1024;
export const LEGACY_STAGING_TOTAL_BYTES = 64 * 1024 * 1024;
const LEGACY_PUBLIC_PAGE_BYTES = 64 * 1024;
const LEGACY_EXPORT_WINDOW_METADATA_BYTES = 64 * 1024;
const OPFS_FILE_ENVELOPE_BYTES = 1024;
const LEGACY_RECOVERY_JOURNAL_TOTAL_BYTES = LEGACY_CHECKPOINT_METADATA_BYTES * 4;

export const PUBLIC_NAMESPACE_PAGE_BYTES = LEGACY_PUBLIC_PAGE_BYTES * MIGRATION_METADATA_MULTIPLIER;
export const PUBLIC_EXPORT_WINDOW_METADATA_BYTES =
  LEGACY_EXPORT_WINDOW_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER;

export interface NamespaceMetadataPolicy {
  readonly format: "legacy" | "raw-bytes-v1";
  readonly multiplier: 1 | 3;
  readonly checkpointMetadataBytes: number;
  readonly stagingMetadataBytes: number;
  readonly stagingEnvelopeHeadroomBytes: number;
  readonly publicPageBytes: number;
  readonly exportWindowMetadataBytes: number;
  /** Pre-decode UTF-16 byte cap for one ordinary base snapshot or journal JSON record. */
  readonly recoveryRecordBytes: number;
  /** Pre-read UTF-8 byte cap for one OPFS outer checksummed snapshot file. */
  readonly recoveryFileBytes: number;
  /** Pre-decode cumulative UTF-16 byte cap across all ordinary IndexedDB journal records. */
  readonly recoveryJournalTotalBytes: number;
  /** Pre-decode cumulative UTF-16 byte cap across all staged IndexedDB journal records. */
  readonly stagingRecoveryJournalTotalBytes: number;
}

export const LEGACY_NAMESPACE_METADATA_POLICY: NamespaceMetadataPolicy = Object.freeze({
  format: "legacy",
  multiplier: 1,
  checkpointMetadataBytes: LEGACY_CHECKPOINT_METADATA_BYTES,
  stagingMetadataBytes: LEGACY_STAGING_METADATA_BYTES,
  stagingEnvelopeHeadroomBytes: 0,
  publicPageBytes: LEGACY_PUBLIC_PAGE_BYTES,
  exportWindowMetadataBytes: LEGACY_EXPORT_WINDOW_METADATA_BYTES,
  recoveryRecordBytes: LEGACY_CHECKPOINT_METADATA_BYTES,
  recoveryFileBytes: Math.ceil(LEGACY_CHECKPOINT_METADATA_BYTES * 1.5) + OPFS_FILE_ENVELOPE_BYTES,
  recoveryJournalTotalBytes: LEGACY_RECOVERY_JOURNAL_TOTAL_BYTES,
  stagingRecoveryJournalTotalBytes: LEGACY_CHECKPOINT_METADATA_BYTES,
});

export const RAW_BYTES_NAMESPACE_METADATA_POLICY: NamespaceMetadataPolicy = Object.freeze({
  format: "raw-bytes-v1",
  multiplier: MIGRATION_METADATA_MULTIPLIER,
  checkpointMetadataBytes: LEGACY_CHECKPOINT_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER,
  stagingMetadataBytes: LEGACY_STAGING_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER,
  stagingEnvelopeHeadroomBytes:
    (LEGACY_STAGING_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER -
      LEGACY_STAGING_METADATA_BYTES) *
    32,
  publicPageBytes: PUBLIC_NAMESPACE_PAGE_BYTES,
  exportWindowMetadataBytes: PUBLIC_EXPORT_WINDOW_METADATA_BYTES,
  recoveryRecordBytes: LEGACY_CHECKPOINT_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER,
  recoveryFileBytes:
    Math.ceil(LEGACY_CHECKPOINT_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER * 1.5) +
    OPFS_FILE_ENVELOPE_BYTES,
  recoveryJournalTotalBytes: LEGACY_RECOVERY_JOURNAL_TOTAL_BYTES * MIGRATION_METADATA_MULTIPLIER,
  stagingRecoveryJournalTotalBytes:
    LEGACY_CHECKPOINT_METADATA_BYTES * MIGRATION_METADATA_MULTIPLIER,
});

/**
 * Check staging total bytes so metadata gets the bounded migration headroom while payload
 * charges stay strictly within the unchanged legacy payload envelope.
 */
export function stagingWithinBudget(
  payloadCharge: number,
  metadataCharge: number,
  envelopeMetadataCharge: number,
  policy: NamespaceMetadataPolicy,
  totalLimit: number,
): boolean {
  if (!Number.isSafeInteger(payloadCharge) || !Number.isSafeInteger(metadataCharge)) return false;
  if (!Number.isSafeInteger(envelopeMetadataCharge)) return false;
  const legacyMetadata = Math.min(metadataCharge, LEGACY_STAGING_METADATA_BYTES);
  const legacyEnvelope = Math.min(envelopeMetadataCharge, LEGACY_STAGING_METADATA_BYTES);
  const payloadBound = payloadCharge + (legacyMetadata + legacyEnvelope) * 16;
  if (!Number.isSafeInteger(payloadBound) || payloadBound > totalLimit) return false;
  const fullTotal = payloadCharge + (metadataCharge + envelopeMetadataCharge) * 16;
  const fullLimit = totalLimit + policy.stagingEnvelopeHeadroomBytes;
  return Number.isSafeInteger(fullTotal) && fullTotal <= fullLimit;
}
