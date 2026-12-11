// Preview 1's open and lookup flag bits and file types. This module imports nothing, so Node-run tools
// (tools/program-wasi-command.ts) load it directly.

export const O_CREAT = 1;
export const O_DIRECTORY = 2;
export const O_EXCL = 4;
export const O_TRUNC = 8;
/** Every oflags bit Preview 1 defines; the libc profile's private bits sit above them. */
export const PREVIEW1_OFLAGS = O_CREAT | O_DIRECTORY | O_EXCL | O_TRUNC;
/** Preview 1's `lookupflags` bit `symlink_follow`. */
export const LOOKUP_SYMLINK_FOLLOW = 1;

// filetype
/** `UNKNOWN`: Preview 1 has no FIFO type, so a FIFO inode and a pipe descriptor report this one. */
export const FT_UNKNOWN = 0;
export const FT_CHAR = 2;
export const FT_DIR = 3;
export const FT_FILE = 4;
/** `SOCKET_DGRAM`: a datagram socket. */
export const FT_SOCKET_DGRAM = 5;
/** `SOCKET_STREAM`: a stream socket, and the type of every socket that does not say otherwise. */
export const FT_SOCKET = 6;
/** `SYMBOLIC_LINK`. */
export const FT_SYMLINK = 7;
