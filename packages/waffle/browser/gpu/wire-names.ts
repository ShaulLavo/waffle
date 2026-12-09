/** Finite string domains of the GPU wire schema, shared by the generator and the replay engine. */

/** Selected `lowering.kind` values in `stream.json`; each names one native replay adapter. */
export const GpuLoweringKind = {
  label: "label",
  method: "method",
  query: "query",
  async: "async",
  descriptorMethod: "descriptor-method",
  writeBuffer: "write-buffer",
  writeTexture: "write-texture",
  setImmediates: "set-immediates",
  property: "property",
  requestAdapter: "request-adapter",
  requestDevice: "request-device",
  surfaceCreate: "surface-create",
  surfaceConfigure: "surface-configure",
  surfaceAcquire: "surface-acquire",
  surfacePresent: "surface-present",
  shaderModule: "shader-module",
  renderPipeline: "render-pipeline",
  errorScope: "error-scope",
} as const;
export type GpuLoweringKind = (typeof GpuLoweringKind)[keyof typeof GpuLoweringKind];

/** Receiver a `label` lowering assigns to. */
export const GpuLabelTarget = {
  native: "native",
  surfaceReference: "surface-reference",
} as const;
export type GpuLabelTarget = (typeof GpuLabelTarget)[keyof typeof GpuLabelTarget];

/** Metadata source a `query` lowering reads. */
export const GpuQueryAdapter = {
  info: "info",
  features: "features",
  limits: "limits",
  hasFeature: "has-feature",
  wgslFeatures: "wgsl-features",
  hasWgslFeature: "has-wgsl-feature",
} as const;
export type GpuQueryAdapter = (typeof GpuQueryAdapter)[keyof typeof GpuQueryAdapter];

/** Promise-returning native members an `async` lowering may drive. */
export const GpuAsyncMember = {
  mapAsync: "mapAsync",
  getCompilationInfo: "getCompilationInfo",
  onSubmittedWorkDone: "onSubmittedWorkDone",
} as const;
export type GpuAsyncMember = (typeof GpuAsyncMember)[keyof typeof GpuAsyncMember];

/** Native members an `error-scope` lowering may drive. */
export const GpuErrorScopeMember = {
  push: "pushErrorScope",
  pop: "popErrorScope",
} as const;
export type GpuErrorScopeMember = (typeof GpuErrorScopeMember)[keyof typeof GpuErrorScopeMember];

/** Encoding context a call is legal in. */
export const GpuCallContext = {
  top: "top",
  encoder: "encoder",
  pass: "pass",
  bundle: "bundle",
} as const;
export type GpuCallContext = (typeof GpuCallContext)[keyof typeof GpuCallContext];

/** Where a handle-returning call delivers its new object. */
export const GpuResultSource = {
  return: "return",
  callback: "callback",
  output: "output",
} as const;
export type GpuResultSource = (typeof GpuResultSource)[keyof typeof GpuResultSource];

/** Scalar field types of the wire layout; prefixed types (`enum.`, `struct.`, ...) stay structural. */
export const GpuWireType = {
  uint16: "uint16",
  uint32: "uint32",
  int32: "int32",
  uint64: "uint64",
  usize: "usize",
  float32: "float32",
  nullableFloat32: "nullable_float32",
  float64: "float64",
  float64Supertype: "float64_supertype",
  bool: "bool",
  nullableBool: "nullable_bool",
  nullableString: "nullable_string",
  string: "string",
  stringWithDefaultEmpty: "string_with_default_empty",
  outString: "out_string",
  handle: "handle",
  token: "token",
  bytes: "bytes",
  rawBytes: "raw-bytes",
} as const;
export type GpuWireType = (typeof GpuWireType)[keyof typeof GpuWireType];

/** Wire values of `bool` and `nullable_bool`, matching WGPUOptionalBool. */
export const GpuOptionalBool = {
  false: 0,
  true: 1,
  undefined: 2,
} as const;

/** Generated struct names the lowering gives special value policies. */
export const GpuStructName = {
  limits: "limits",
  passTimestampWrites: "pass_timestamp_writes",
} as const;
