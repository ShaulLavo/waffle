export {
  DEFAULT_EXECUTABLE_PROFILE,
  VfsCompileCache,
  readRevisionRange,
  type AdmitExecutableOptions,
  type AdmittedExecutable,
  type CompileCacheStats,
  type ExecutableLease,
  type ExecutableProfile,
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
