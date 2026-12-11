# Nested region groups in the outliner

Status: Approved (2026-12-11), next after compact captures land.

## The limit

`outline::select` packs an arm's items into regions, and each region becomes an outlined function. Regions nest only through constructs: a shrunk `block`, `loop` or `if` may sit inside a region, but the regions cut at one level of an arm are all called from that arm. Each call site is a stub in the caller that loads every frame value, calls the region, stores every value back and dispatches its exits (`emit::region::call_region`, sized by `Selector::stub_bytes`). Its size grows with the frame: about `values * 2 * 3` bytes.

With 990 values a stub is about 5.9 KB, so about 16 stubs fill the 96,000-byte outline limit (`OUTLINE_ABOVE`). A flat body that needs more regions than that stays over the limit after every outline attempt. With 990 locals and 170,000 plain statements the normal and resume bodies stay at 108,409 bytes with 19 regions, in `transform()` alone and in `process()`, which sizes them exactly. The function is counted in `functionsOverTarget` and the bodies are cutoff breaches.

## The fix

Let a region call regions: when an arm's stubs alone would be over the limit, group consecutive regions into an outer region whose function holds their stubs, so the arm holds one stub per group. Group recursively until the arm fits. The outer region takes and returns the frame values like any region, and routes rewinds into the region it holds. The selector sizes a group's function from its stubs and its own overhead, measured like any other piece.

## Tests

- Flip `a_flat_body_too_wide_for_its_region_stubs_is_counted` in `crates/wafflify/tests/process.rs`: 990 locals and 170,000 statements give no body over its limit, `functionsOverTarget: 0` and no breach.
- The process sweep and fuzz sweep stay free of mismatches, with rewinds through grouped regions.
- CPython, bun and dash output sizes, reported against the commit before the change.
