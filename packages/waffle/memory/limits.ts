export interface WasmLimits {
  readonly flags: number;
  readonly initial: number;
  readonly maximum: number | undefined;
  readonly shared: boolean;
}

/** Decode a Wasm limits tuple `(flags, initial, maximum?)`, keeping flag policy local to the caller. */
export function decodeWasmLimits(
  readU32: () => number,
  validateFlags: (flags: number) => void,
): WasmLimits {
  const flags = readU32();
  validateFlags(flags);
  const initial = readU32();
  const maximum = flags & 1 ? readU32() : undefined;
  return { flags, initial, maximum, shared: Boolean(flags & 2) };
}
