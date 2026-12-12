import { WasmForkImport, WasmImportModule } from "../memory/wasm-format.js"

/** The continuation contract printed by `wafflify abi --json`. Its revision is independent
 * of the tool revision in a prepared program's receipt. */
export const ContinuationAbi = Object.freeze({
  abi_revision: 1,
  fork_profile: "continuation",
  imports: Object.freeze({
    intrinsic_module: "wafflify",
    suspend: "suspend",
    host_module: WasmImportModule.RuntimeProc,
    fork_reserve: WasmForkImport.Reserve,
    fork_resume: WasmForkImport.Resume,
  } as const),
  exports: Object.freeze({
    root: "_start",
    state: "__wafflify_state",
    arena: "__wafflify_arena",
    rewind: "__wafflify_rewind",
    abi_global: "__wafflify_abi",
  } as const),
  modes: Object.freeze({ NORMAL: 0, CAPTURE: 1, REWIND: 2, CAPTURED: 3, FAILED: 4 } as const),
  arena_magic: 0x3159_4657, // WFY1, little-endian
  header: Object.freeze({
    magic: 0,
    abi_revision: 4,
    generation: 8,
    first_chunk_base: 12,
    first_chunk_capacity: 16,
    top: 20,
    top_chunk_base: 24,
    spare_head: 28,
    bytes: 32,
  } as const),
  chunk: Object.freeze({
    previous_base: 0,
    previous_top: 4,
    capacity: 8,
    next_spare: 12,
    bytes: 16,
  } as const),
  record: Object.freeze({ trailer_bytes: 8, globals_image_marker: 0xffff_ffff } as const),
  static_arena: Object.freeze({ bytes: 64 * 1024, align: 16 } as const),
} as const)
