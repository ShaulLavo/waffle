import { FilesystemError } from "../core/filesystem.js";

/** Options for bounding host-side file reads before hydrating or copying payloads. */
export interface ReadFileOptions {
  /** Maximum file size in bytes. Rejects with FileSizeLimitError (EFBIG) when exceeded. */
  readonly maxBytes?: number;
}

/** Raised when runtime.filesystem.readFile rejects a file exceeding options.maxBytes. */
export class FileSizeLimitError extends Error {
  readonly code = "EFBIG" as const;
  readonly errno = 22;

  constructor(
    readonly path: string,
    readonly maxBytes: number,
    cause?: unknown,
  ) {
    super(
      `File ${path} exceeds maximum size of ${maxBytes} bytes`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "FileSizeLimitError";
  }
}

export interface ReadFileLimitExceeded {
  readonly limitExceeded: true;
}

export const READ_FILE_LIMIT_EXCEEDED: ReadFileLimitExceeded = Object.freeze({
  limitExceeded: true,
});

export function isReadFileLimitExceeded(value: unknown): value is ReadFileLimitExceeded {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly limitExceeded?: unknown }).limitExceeded === true
  );
}

export function parseOptionalMaxBytes(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new FilesystemError(28, "maxBytes must be a non-negative safe integer");
  return value;
}

export function validateMaxBytesOption(options?: ReadFileOptions): number | undefined {
  const maxBytes = options?.maxBytes;
  if (maxBytes === undefined) return undefined;
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("maxBytes must be a non-negative safe integer");
  return maxBytes;
}
