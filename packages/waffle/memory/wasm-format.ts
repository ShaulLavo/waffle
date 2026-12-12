// Binary-format values of core WebAssembly (plus the proposals the admission and fork tooling
// accept). No imports, so runtime admission, linking and build tooling share one table. Tables are
// frozen at evaluation: the module is served to guest-reachable Workers.

/** Value and reference type bytes. `Ref` and `RefNull` introduce a heap type and are GC-only. */
export const WasmValType = Object.freeze({
  I32: 0x7f,
  I64: 0x7e,
  F32: 0x7d,
  F64: 0x7c,
  V128: 0x7b,
  ExnRef: 0x69,
  FuncRef: 0x70,
  ExternRef: 0x6f,
  RefNull: 0x63,
  Ref: 0x64,
} as const)

/** Leading byte of a function type entry. */
export const WASM_FUNC_TYPE = 0x60
/** Block type byte of a block that produces no value. */
export const WASM_BLOCK_VOID = 0x40

export const WasmImportKind = Object.freeze({
  Function: 0,
  Table: 1,
  Memory: 2,
  Global: 3,
  Tag: 4,
} as const)

export const WasmSection = Object.freeze({
  Custom: 0,
  Type: 1,
  Import: 2,
  Function: 3,
  Table: 4,
  Memory: 5,
  Global: 6,
  Export: 7,
  Start: 8,
  Element: 9,
  Code: 10,
  Data: 11,
  DataCount: 12,
  Tag: 13,
} as const)

/** Single-byte opcodes. `*First` and `*Last` bound contiguous families. */
export const WasmOp = Object.freeze({
  Unreachable: 0x00,
  Nop: 0x01,
  Block: 0x02,
  Loop: 0x03,
  If: 0x04,
  Else: 0x05,
  /** Legacy exception-handling `try`; group images decode it as a block opener. */
  LegacyTry: 0x06,
  Throw: 0x08,
  ThrowRef: 0x0a,
  End: 0x0b,
  Br: 0x0c,
  BrIf: 0x0d,
  BrTable: 0x0e,
  Return: 0x0f,
  Call: 0x10,
  CallIndirect: 0x11,
  ReturnCall: 0x12,
  ReturnCallIndirect: 0x13,
  Drop: 0x1a,
  Select: 0x1b,
  SelectTyped: 0x1c,
  TryTable: 0x1f,
  LocalGet: 0x20,
  LocalSet: 0x21,
  LocalTee: 0x22,
  GlobalGet: 0x23,
  GlobalSet: 0x24,
  TableGet: 0x25,
  TableSet: 0x26,
  LoadFirst: 0x28,
  LoadLast: 0x35,
  StoreFirst: 0x36,
  StoreLast: 0x3e,
  MemorySize: 0x3f,
  MemoryGrow: 0x40,
  I32Const: 0x41,
  I64Const: 0x42,
  F32Const: 0x43,
  F64Const: 0x44,
  NumericFirst: 0x45,
  I32Eqz: 0x45,
  I32LtS: 0x48,
  I64Eqz: 0x50,
  /** Unary numeric runs: clz..popcnt, abs..sqrt and the conversions up to `NumericLast`. */
  I32Clz: 0x67,
  I32Popcnt: 0x69,
  I64Clz: 0x79,
  I64Popcnt: 0x7b,
  F32Abs: 0x8b,
  F32Sqrt: 0x91,
  F64Abs: 0x99,
  F64Sqrt: 0x9f,
  I32WrapI64: 0xa7,
  I32Add: 0x6a,
  I32Sub: 0x6b,
  I32Mul: 0x6c,
  I64Add: 0x7c,
  I64Sub: 0x7d,
  I64Mul: 0x7e,
  NumericLast: 0xc4,
  RefNull: 0xd0,
  RefIsNull: 0xd1,
  RefFunc: 0xd2,
  /** Prefixes of the bulk-memory/saturating, SIMD and threads opcode spaces. */
  PrefixMisc: 0xfc,
  PrefixSimd: 0xfd,
  PrefixAtomic: 0xfe,
} as const)

/** Immediate sizes in bytes of `f32.const`, `f64.const` and a `v128` constant or shuffle. */
export const WASM_F32_BYTES = 4
export const WASM_F64_BYTES = 8
export const WASM_V128_BYTES = 16

/** The alignment exponent (log2 of bytes) the memarg of each atomic wait must carry. */
export const WASM_WAIT32_ALIGN_LOG2 = 2
export const WASM_WAIT64_ALIGN_LOG2 = 3

/** Global mutability byte. */
export const WasmMutability = Object.freeze({ Const: 0, Var: 1 } as const)

/** Element segment flag values (binary format, bulk-memory and reference-types encodings). */
export const WasmElemSegment = Object.freeze({
  ActiveFuncs: 0,
  PassiveFuncs: 1,
  ActiveTableFuncs: 2,
  DeclarativeFuncs: 3,
  ActiveExprs: 4,
  PassiveExprs: 5,
  ActiveTableExprs: 6,
  DeclarativeExprs: 7,
} as const)

/** Data segment flag values. */
export const WasmDataSegment = Object.freeze({ Active: 0, Passive: 1, ActiveMemory: 2 } as const)

/** `try_table` catch clause kinds. */
export const WasmCatch = Object.freeze({
  Catch: 0,
  CatchRef: 1,
  CatchAll: 2,
  CatchAllRef: 3,
} as const)

/** Block and heap types as signed LEB33 values: a negative value is a one-byte type. */
export const WasmSignedType = Object.freeze({
  Void: -64,
  I32: -1,
  I64: -2,
  F32: -3,
  F64: -4,
  V128: -5,
  FuncRef: -16,
  ExternRef: -17,
  ExnRef: -23,
} as const)

/** Sub-opcodes after `WasmOp.PrefixMisc` that the admission and fork tooling distinguish. */
export const WasmMisc = Object.freeze({
  TruncSatLast: 7,
  MemoryInit: 8,
  DataDrop: 9,
  MemoryCopy: 10,
  MemoryFill: 11,
  TableInit: 12,
  ElemDrop: 13,
  TableCopy: 14,
  TableGrow: 15,
  TableSize: 16,
  TableFill: 17,
} as const)

/** Sub-opcodes after `WasmOp.PrefixSimd`. */
export const WasmSimd = Object.freeze({
  MemoryLast: 0x0b,
  V128Const: 0x0c,
  Shuffle: 0x0d,
  LaneFirst: 0x15,
  ExtractLaneLast: 0x1a,
  LaneLast: 0x22,
  Bitselect: 0x52,
  LoadLaneFirst: 0x54,
  LoadLaneLast: 0x5b,
  LoadZero32: 0x5c,
  LoadZero64: 0x5d,
  /** Highest SIMD sub-opcode of the relaxed-SIMD space. */
  Last: 0x113,
} as const)

/** Sub-opcodes after `WasmOp.PrefixAtomic`. */
export const WasmAtomic = Object.freeze({
  Notify: 0,
  Wait32: 1,
  Wait64: 2,
  Fence: 3,
  LoadFirst: 0x10,
  LoadLast: 0x16,
  StoreFirst: 0x17,
  StoreLast: 0x1d,
  RmwFirst: 0x1e,
  CmpxchgFirst: 0x48,
  RmwLast: 0x4e,
} as const)

/** Import module namespaces a guest links against. */
export const WasmImportModule = Object.freeze({
  Env: "env",
  RuntimeFs: "runtime_fs",
  RuntimeNet: "runtime_net",
  RuntimeProc: "runtime_proc",
  WasiPreview1: "wasi_snapshot_preview1",
} as const)

/** `WebAssembly.Module.imports/exports` kind strings, as the JavaScript API reports them. */
export const WasmJsKind = Object.freeze({
  Function: "function",
  Table: "table",
  Memory: "memory",
  Global: "global",
  Tag: "tag",
} as const satisfies Record<string, ReturnType<typeof WebAssembly.Module.imports>[number]["kind"]>)

/** The name under which a guest exports, or imports from `env`, its linear memory. */
export const WASM_MEMORY_NAME = "memory"

/** Custom section names that mark relocatable or dynamically linked modules. */
export const WasmCustomSection = Object.freeze({
  Linking: "linking",
  Dylink: "dylink",
  Dylink0: "dylink.0",
} as const)

/*
 * The two domains below are plain `as const` literals, not `Object.freeze` calls, so a bundle
 * that imports this module without them (core does) drops them.
 */

/** The wasi-threads ABI: the `wasi.thread-spawn` import and the `wasi_thread_start` entry export. */
export const WasiThreads = {
  Module: "wasi",
  Spawn: "thread-spawn",
  Start: "wasi_thread_start",
} as const

/** The checkpoint's host call, which the interrupt rewriter adds to `WasmImportModule.RuntimeProc`. */
export const WASM_FATAL_IMPORT = "__waffle_fatal"

/** Supervised wait imports the interrupt rewriter adds to `WasmImportModule.RuntimeProc`. */
export const WasmWaitImport = {
  Wait32: "__waffle_wait32",
  Wait64: "__waffle_wait64",
} as const

/** Fork-profile function imports of `WasmImportModule.RuntimeProc`. */
export const WasmForkImport = Object.freeze({
  Begin: "fork_begin",
  Exit: "fork_exit",
  Restore: "fork_restore",
  Reserve: "fork_reserve",
  Resume: "fork_resume",
} as const)
export type WasmForkImport = (typeof WasmForkImport)[keyof typeof WasmForkImport]
