import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { programReleaseDirectory, workspaceRoot } from "./build-config.ts";
import { readProgramLocaleProof } from "../../../tools/program-locales/prepare.ts";
import { usesProgramCatalogs } from "../../../tools/program-locales/selection.ts";
import { coreutilsNames, verificationOptions } from "./programs.ts";

const receiptName = "source-sha256.txt";
type Verify = typeof verifyWasiGuest;
/** The directory that holds one program's raw guest and locale proof. */
export type RawDirectory = (name: string) => string;

function receipt(root: string, directory: RawDirectory, verifier: Verify): string {
  const source = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assert.match(source, /^[a-f0-9]{40}$/);
  const line = (name: string, file: string) => {
    const bytes = readFileSync(resolve(directory(name), file));
    return `${createHash("sha256").update(bytes).digest("hex")}  ${file}`;
  };
  const hashes = coreutilsNames.flatMap((name) => {
    const path = resolve(directory(name), `${name}.wasm`);
    verifier(path, verificationOptions(name));
    if (!usesProgramCatalogs(name)) return [line(name, `${name}.wasm`)];
    readProgramLocaleProof(path, name);
    // The proof carries the generated catalog source, so its bytes are part of the receipt.
    return [line(name, `${name}.wasm`), line(name, `${name}.wasm.locales.json`)];
  });
  return [`source ${source}`].concat(hashes).join("\n") + "\n";
}

function copyCoreutils(source: RawDirectory, destination: RawDirectory) {
  for (const name of coreutilsNames) {
    mkdirSync(destination(name), { recursive: true });
    const files = usesProgramCatalogs(name)
      ? [`${name}.wasm`, `${name}.wasm.locales.json`]
      : [`${name}.wasm`];
    for (const file of files)
      copyFileSync(resolve(source(name), file), resolve(destination(name), file));
  }
}

export function writeCoreutilsArtifacts(
  root: string,
  release: RawDirectory,
  output: string,
  verifier: Verify = verifyWasiGuest,
) {
  const contents = receipt(root, release, verifier);
  copyCoreutils(release, () => output);
  writeFileSync(resolve(output, receiptName), contents);
}

export function stageCoreutilsArtifacts(
  root: string,
  source: string,
  release: RawDirectory,
  verifier: Verify = verifyWasiGuest,
) {
  assert.equal(
    readFileSync(resolve(source, receiptName), "utf8"),
    receipt(root, () => source, verifier),
    "Coreutils artifacts must match this exact source and every verified guest hash",
  );
  copyCoreutils(() => source, release);
  console.log(`Reused verified coreutils artifacts from ${source}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeCoreutilsArtifacts(
    workspaceRoot,
    programReleaseDirectory,
    resolve(workspaceRoot, ".build/utility-artifacts"),
  );
}
