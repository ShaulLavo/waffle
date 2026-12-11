//! The fork continuation ABI shared by the pass, libc and the runner.
//!
//! Every value here is defined once. The TypeScript runner keeps one matching `const` object,
//! and a conformance test compares it with `wafflify abi --json`.

/// The ABI revision. The pass exports it as `__wafflify_abi` and writes it into every arena
/// header. The runner refuses a module whose revision differs, with `ENOEXEC`.
pub const ABI_REVISION: u32 = 1;

/// The fork profile a prepared program's receipt names when the pass transformed it.
pub const FORK_PROFILE: &str = "continuation";

/// Import module of the build-time intrinsic.
pub const INTRINSIC_MODULE: &str = "wafflify";
/// `wafflify.suspend(i32 arena, i32 len) -> i32`: called by libc, replaced by the pass.
pub const SUSPEND_IMPORT: &str = "suspend";

/// What the leaf, standing in for `wafflify.suspend`, returns to libc.
pub mod suspend {
    /// The first return, in the instance that forks: the caller's post-call check unwinds.
    pub const CAPTURING: u32 = 0;
    /// The second return, after a rewind reached the leaf: the program resumes.
    pub const RESUMED: u32 = 1;
}

/// Host import module for the fork gates.
pub const HOST_MODULE: &str = "runtime_proc";
/// `runtime_proc.fork_reserve() -> i32`: admission and stage, before the intrinsic.
pub const FORK_RESERVE_IMPORT: &str = "fork_reserve";
/// `runtime_proc.fork_resume() -> i32`: called after the leaf resumes.
pub const FORK_RESUME_IMPORT: &str = "fork_resume";

/// The root export the pass wraps.
pub const ROOT_EXPORT: &str = "_start";
/// `__wafflify_state() -> i32`: the current [`Mode`].
pub const STATE_EXPORT: &str = "__wafflify_state";
/// `__wafflify_arena() -> i32`: the arena header's address after a capture.
pub const ARENA_EXPORT: &str = "__wafflify_arena";
/// `__wafflify_rewind(i32 arena)`: starts a rewind from a captured arena.
pub const REWIND_EXPORT: &str = "__wafflify_rewind";
/// Exported immutable i32 global holding [`ABI_REVISION`].
pub const ABI_GLOBAL_EXPORT: &str = "__wafflify_abi";
/// Every export the pass adds. An input that already exports one of these names is rejected.
pub const PASS_EXPORTS: [&str; 4] = [STATE_EXPORT, ARENA_EXPORT, REWIND_EXPORT, ABI_GLOBAL_EXPORT];

/// The pass's mode, held in a private global and read through `__wafflify_state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Mode {
    Normal = 0,
    Capture = 1,
    Rewind = 2,
    Captured = 3,
    Failed = 4,
}

impl Mode {
    /// Every mode, in value order.
    pub const ALL: [Mode; 5] = [
        Mode::Normal,
        Mode::Capture,
        Mode::Rewind,
        Mode::Captured,
        Mode::Failed,
    ];

    pub const fn name(self) -> &'static str {
        match self {
            Mode::Normal => "NORMAL",
            Mode::Capture => "CAPTURE",
            Mode::Rewind => "REWIND",
            Mode::Captured => "CAPTURED",
            Mode::Failed => "FAILED",
        }
    }

    pub const fn value(self) -> u32 {
        self as u32
    }
}

/// `WFY1`, read as a little-endian `u32` from the first four header bytes.
pub const ARENA_MAGIC: u32 = u32::from_le_bytes(*b"WFY1");

/// Arena header fields, each a little-endian `u32` at this byte offset from the arena base.
pub mod header {
    pub const MAGIC: u32 = 0;
    pub const ABI_REVISION: u32 = 4;
    pub const GENERATION: u32 = 8;
    pub const FIRST_CHUNK_BASE: u32 = 12;
    pub const FIRST_CHUNK_CAPACITY: u32 = 16;
    pub const TOP: u32 = 20;
    pub const TOP_CHUNK_BASE: u32 = 24;
    pub const SPARE_HEAD: u32 = 28;
    /// Size of the arena header.
    pub const BYTES: u32 = 32;
}

/// Chunk header fields, at this byte offset from each chunk's base.
pub mod chunk {
    pub const PREVIOUS_BASE: u32 = 0;
    pub const PREVIOUS_TOP: u32 = 4;
    pub const CAPACITY: u32 = 8;
    pub const NEXT_SPARE: u32 = 12;
    /// Size of a chunk header; a chunk's records start this far past its base.
    pub const BYTES: u32 = 16;
}

/// Record trailers, at the top of each record.
pub mod record {
    /// A record's trailer: `u32 site ID, u32 function ID`, read at `top - 8`.
    pub const TRAILER_BYTES: u32 = 8;
    /// Offset of the site ID in a trailer.
    pub const SITE_ID: u32 = 0;
    /// Offset of the function ID in a trailer.
    pub const FUNCTION_ID: u32 = 4;
    /// The function ID slot of the globals image's trailer (`u32 size, u32 marker`).
    pub const GLOBALS_IMAGE_MARKER: u32 = 0xFFFF_FFFF;
}

/// libc's static arena: a zeroed buffer of this size and alignment that libc never touches.
pub const STATIC_ARENA_BYTES: u32 = 64 * 1024;
pub const STATIC_ARENA_ALIGN: u32 = 16;
