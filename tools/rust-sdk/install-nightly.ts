import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { RUST_NIGHTLY } from "./target.ts"

await runOwned(
  [
    "rustup",
    "toolchain",
    "install",
    RUST_NIGHTLY,
    "--profile",
    "minimal",
    "--component",
    "rust-src",
    "--no-self-update",
  ],
  {},
)
