import type { FilesystemVersion } from "./rooted.js";

/** Proof that the filesystem owner committed the cut containing this write. */
export interface DurableWriteReceipt {
  readonly ownerId: string;
  readonly operation: bigint;
  readonly generation: number;
  /** The exact resulting revision for a rooted write. */
  readonly version?: FilesystemVersion;
}

export type DurableWriteErrorCode = "OWNER_LOST" | "QUOTA_EXCEEDED" | "CHECKPOINT_FAILED";

function durableWriteErrorMessage(code: DurableWriteErrorCode, errno?: number): string {
  if (code === "OWNER_LOST") return "The filesystem owner changed before confirming this write";
  if (code === "QUOTA_EXCEEDED") {
    return "Filesystem storage quota prevented this write from committing";
  }
  const suffix = errno === undefined ? "" : ` (errno ${errno})`;
  return `Filesystem storage checkpoint failed${suffix}`;
}

export class DurableWriteError extends Error {
  override readonly name = "DurableWriteError";
  constructor(
    readonly code: DurableWriteErrorCode,
    /** Resulting live VFS revision when the mutation applied before checkpointing failed (always undefined for OWNER_LOST). */
    readonly appliedVersion?: FilesystemVersion,
    readonly errno?: number,
  ) {
    super(durableWriteErrorMessage(code, errno));
  }
}

export const WRITE_FILE_DURABLE = "writeFileDurable";
export const durableWriteOwnerLost = { code: "OWNER_LOST" } as const;

export type DurableWriteOutcome =
  | DurableWriteReceipt
  | {
      readonly code: DurableWriteErrorCode;
      readonly appliedVersion?: FilesystemVersion;
      readonly errno?: number;
    }
  | { readonly errno: number; readonly appliedVersion?: FilesystemVersion };
