// Type, function, one-page memory and export sections: `memory` plus a `_start` of type () -> ().
const header = [
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 7, 19, 2, 6, 109, 101,
  109, 111, 114, 121, 2, 0, 6, 95, 115, 116, 97, 114, 116, 0, 0,
];
const emptyStart = [10, 4, 1, 2, 0, 11];
// `loop br 0 end`: a `_start` that never returns.
const loopingStart = [10, 9, 1, 7, 0, 3, 64, 12, 0, 11, 11];

/** A fresh copy of the bytes of a tiny no-import preview1 command whose `_start` returns or spins. */
export function preview1CommandBytes(
  options: { readonly loop?: boolean } = {},
): Uint8Array<ArrayBuffer> {
  return new Uint8Array(header.concat(options.loop ? loopingStart : emptyStart));
}

/** The compiled preview1 command whose `_start` returns at once; modules are immutable. */
export const preview1CommandModule = new WebAssembly.Module(preview1CommandBytes());
