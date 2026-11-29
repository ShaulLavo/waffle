import type { FilesystemVersion } from "./rooted.js";

/** Proof that the filesystem owner committed the cut containing this write. */
export interface DurableWriteReceipt {
  readonly ownerId: string;
  readonly operation: bigint;
  readonly generation: number;
  /** The exact resulting revision for a rooted write. */
  readonly version?: FilesystemVersion;
}

export type DurableWriteErrorCode = "OWNER_LOST" | "QUOTA_EXCEEDED";

export class DurableWriteError extends Error {
  override readonly name = "DurableWriteError";
  constructor(readonly code: DurableWriteErrorCode) {
    super(
      code === "OWNER_LOST"
        ? "The filesystem owner changed before confirming this write"
        : "Filesystem storage quota prevented this write from committing",
    );
  }
}

export const WRITE_FILE_DURABLE = "writeFileDurable";
export const durableWriteOwnerLost = { code: "OWNER_LOST" } as const;

export type DurableWriteOutcome =
  | DurableWriteReceipt
  | { readonly code: DurableWriteErrorCode }
  | { readonly errno: number };
