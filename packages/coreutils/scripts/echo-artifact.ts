import {
  programBytesIdentity,
  validateProgramDerivation,
} from "../../../tools/program-derivation.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  githubIdentity,
  sha256,
  sourceInputs,
  verifyXargsArtifact,
  waffleLibcInputPaths,
  workspaceRoot,
} from "../../findutils/scripts/xargs-artifact.ts";
import { readProgramLocaleProof } from "../../../tools/program-locales/prepare.ts";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { verificationOptions } from "./programs.ts";
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";

const input = process.env.ECHO_XARGS_ARTIFACT;
assert.ok(input, "same-run qualified xargs artifact required");
const xargs = verifyXargsArtifact(input);
const guest = resolve(workspaceRoot, ".build/coreutils/wasm32-wasip1/release/echo.wasm");
verifyWasiGuest(guest, verificationOptions("echo"));
const bytes = readFileSync(guest);
const finalized = readFileSync(resolve(workspaceRoot, "packages/coreutils/dist/echo.wasm"));
const derivation: unknown = JSON.parse(
  readFileSync(resolve(workspaceRoot, "packages/coreutils/dist/echo-program.json"), "utf8"),
);
const symbols = readFileSync(resolve(workspaceRoot, "packages/coreutils/dist/echo-symbols.json"));
validateProgramDerivation(derivation, finalized, undefined, symbols, wafflifyPreparation);
assert.ok(derivation && typeof derivation === "object" && "input" in derivation);
assert.deepEqual(derivation.input, programBytesIdentity(bytes));

const proof = {
  schema: "waffle-echo-xargs-qualified-pair/v1",
  identity: githubIdentity(),
  echoInputs: sourceInputs(
    [
      "Cargo.toml",
      "Cargo.lock",
      "rust-toolchain.toml",
      "packages/coreutils/crates/echo",
      "packages/coreutils/scripts/build-echo.ts",
      "packages/coreutils/scripts/build-family.ts",
      "packages/coreutils/scripts/build-config.ts",
      "packages/coreutils/scripts/programs.ts",
      "packages/coreutils/scripts/echo-artifact.ts",
      "packages/coreutils/provenance/echo.source.json",
      "tools/program-build-tools.ts",
      "tools/program-fork-verifier.ts",
      "tools/program-fork-wasm.ts",
      "tools/program-optimize.ts",
      "tools/program-derivation.ts",
      "tools/program-symbols.ts",
      "tools/program-locales",
    ].concat(waffleLibcInputPaths),
  ),
  locales: readProgramLocaleProof(guest, "echo"),
  echoGuest: { bytes: bytes.length, sha256: sha256(bytes) },
  xargs: xargs.receipt,
  acceptance:
    "actual echo WASI direct flags/bytes/closed-fd controls; before127/after0 real xargs pipe; grouping/argv; cancellation after echo output on open input; cleanup",
};
const output = resolve(workspaceRoot, ".build/echo-artifact");
mkdirSync(output, { recursive: true });
copyFileSync(guest, resolve(output, "echo.wasm"));
copyFileSync(`${guest}.locales.json`, resolve(output, "echo.wasm.locales.json"));
writeFileSync(resolve(output, "receipt.json"), JSON.stringify(proof, null, 2) + "\n");
console.log(JSON.stringify(proof));
