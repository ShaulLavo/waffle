export {
  DEFAULT_EXECUTABLE_PROFILE,
  VfsCompileCache,
  readRevisionRange,
  type AdmitExecutableOptions,
  type AdmittedExecutable,
  type CompileCacheStats,
  type ExecutableLease,
  type ExecutableProfile,
  type ScriptLease,
  type VfsCompileCacheOptions,
} from "./admission.js";
export {
  ProcessImageBinding,
  WAFFLE_RESOURCE_FD_ENV,
  WAFFLE_RESOURCE_PREOPEN_NAME,
  execProcessImage,
  resolveProcessResourceRoot,
  type ExecImageOptions,
  type ExecImageResult,
} from "./image.js";
export {
  DEFAULT_MAX_WASM_MEMORY_PAGES,
  isWasmBinaryHeader,
  validateWasmBinaryAndProfile,
} from "./wasm-validate.js";
