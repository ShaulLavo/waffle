export { Wasi, WasiExit } from "./wasi.js";
export { type Stream } from "./descriptors.js";
export type {
  FileSystem,
  FileHandle,
  FileStat,
  FileTime,
  DirectoryEntry,
  ResolvedPath,
} from "./filesystem.js";
export { normalize, dirname, basename } from "./path.js";
