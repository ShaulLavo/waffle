// Preview 1's open and lookup flag bits. This module imports nothing, so Node-run tools
// (tools/program-wasi-command.ts) load it directly.

export const O_CREAT = 1;
export const O_DIRECTORY = 2;
export const O_EXCL = 4;
export const O_TRUNC = 8;
/** Every oflags bit Preview 1 defines; the libc profile's private bits sit above them. */
export const PREVIEW1_OFLAGS = O_CREAT | O_DIRECTORY | O_EXCL | O_TRUNC;
/** Preview 1's `lookupflags` bit `symlink_follow`. */
export const LOOKUP_SYMLINK_FOLLOW = 1;
