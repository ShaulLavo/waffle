/**
 * The hang cap for a test that runs whole-project authority scans. A scan builds and type-checks a
 * TypeScript program over the guest-reachable runtime: about a second alone, but over 20 seconds
 * on a loaded CI runner. Only a hang reaches this cap, which is several times the slowest seen.
 */
export const AUTHORITY_SCAN_HANG_CAP_MS = 120_000
