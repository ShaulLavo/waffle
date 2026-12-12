import { PAGE_BYTES } from "./wasm-pages.ts"

// Shared by the linker and page ledger. The CI producer loads this before package preparation.
export const WAFFLIFY_MAXIMUM_PAGES = 4096
export const WAFFLIFY_MAXIMUM_BYTES = WAFFLIFY_MAXIMUM_PAGES * PAGE_BYTES
