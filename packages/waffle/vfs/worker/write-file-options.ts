import type { WriteFileOptions } from "../runtime-bridge.js";

export interface ParsedWriteFileOptions {
  readonly durable: boolean;
  readonly exclusive: boolean;
  readonly mode: number | undefined;
  readonly ifContent: Uint8Array | undefined;
}

export function parseWriteFileOptions(options: unknown): ParsedWriteFileOptions {
  if (options === undefined) {
    return { durable: false, exclusive: false, mode: undefined, ifContent: undefined };
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("writeFile options must be an object");
  }
  const opts = options as WriteFileOptions;
  if (opts.ifContent !== undefined && !(opts.ifContent instanceof Uint8Array)) {
    throw new TypeError("writeFile ifContent must be a Uint8Array");
  }
  if (opts.ifContent !== undefined && opts.exclusive === true) {
    throw new TypeError("writeFile ifContent cannot be combined with exclusive");
  }
  if (opts.ifContent !== undefined && opts.mode !== undefined) {
    throw new TypeError("writeFile ifContent cannot be combined with mode");
  }
  validateWriteFileMode(opts.mode);
  return {
    durable: opts.durable === true,
    exclusive: opts.exclusive === true,
    mode: opts.mode,
    ifContent: opts.ifContent !== undefined ? new Uint8Array(opts.ifContent) : undefined,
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
