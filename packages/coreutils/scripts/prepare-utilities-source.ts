import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  ownedLocaleSourceIdentity,
  type OwnedLocaleSource,
} from "../../../tools/program-locales/prepare.ts";

export const utilitiesRevision = "07763857f6b9a547742a994b58aef0ccd036198b";
const root = resolve(import.meta.dirname, "..");
const crate = resolve(root, "crates/utilities");
const patch = resolve(crate, "patches/wasi-utilities.patch");
export const utilitiesSource = resolve(root, ".sources/utilities");

function git(source: string, args: readonly string[]) {
  return execFileSync("git", ["-C", source].concat(args), { encoding: "utf8" });
}

function upstreamSource() {
  const selected = process.env.UTILITIES_UPSTREAM_SOURCE;
  if (selected) return selected;
  const cache = resolve(process.env.CARGO_HOME ?? resolve(homedir(), ".cargo"), "git/checkouts");
  const repositories = readdirSync(cache).filter((name) => name.startsWith("coreutils-"));
  const checkouts = repositories.flatMap((name) => {
    const repository = resolve(cache, name);
    return readdirSync(repository).map((entry) => resolve(repository, entry));
  });
  const source = checkouts.find(
    (path) =>
      existsSync(resolve(path, ".git")) &&
      git(path, ["rev-parse", "HEAD"]).trim() === utilitiesRevision,
  );
  assert.ok(source, "Set UTILITIES_UPSTREAM_SOURCE to the exact pinned Cargo Git checkout");
  return source;
}

function inputs() {
  return [import.meta.filename, resolve(root, "../../tools/program-locales/prepare.ts"), patch].map(
    (path) => createHash("sha256").update(readFileSync(path)).digest("hex"),
  );
}

function materialize(source: string, destination: string) {
  const archive = execFileSync("git", ["-C", source, "archive", utilitiesRevision], {
    maxBuffer: 128 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", destination], { input: archive });
  const manifest = resolve(destination, "Cargo.toml");
  const original = readFileSync(manifest, "utf8");
  const workspace = original.slice(
    original.indexOf("[workspace]"),
    original.indexOf("\n[dependencies]\n"),
  );
  const members =
    '["src/uucore", "src/uucore_procs", "src/uu/cat", "src/uu/dd", "src/uu/head", "src/uu/mkdir", "src/uu/tail"]';
  writeFileSync(manifest, workspace.replace(/members = \[[\s\S]*?\n\]/, `members = ${members}`));
  execFileSync("git", ["apply", "--verbose", patch], {
    cwd: destination,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(destination) },
  });
  assert.match(
    readFileSync(resolve(destination, "src/uu/cat/src/cat.rs"), "utf8"),
    /cat_wasi_path[\s\S]*report_wasi_cat_error/,
  );
  assert.match(
    readFileSync(resolve(destination, "src/uu/mkdir/src/mkdir.rs"), "utf8"),
    /validate_wasi_mode[\s\S]*apply_wasi_dir_mode/,
  );
  assert.match(
    readFileSync(resolve(destination, "src/uu/head/src/head.rs"), "utf8"),
    /head_wasi_stdin/,
  );
  assert.match(
    readFileSync(resolve(destination, "src/uu/tail/src/paths.rs"), "utf8"),
    /waffle_stdin_init_errno/,
  );
  assert.match(
    readFileSync(resolve(destination, "src/uu/tail/src/tail.rs"), "utf8"),
    /open_wasi_file[\s\S]*can_use_bounded_tail/,
  );
}

function sealed(): OwnedLocaleSource {
  const receipt = readFileSync(resolve(utilitiesSource, "waffle-source.json"));
  return {
    directory: utilitiesSource,
    revision: utilitiesRevision,
    receiptSha256: createHash("sha256").update(receipt).digest("hex"),
  };
}

/** Exports, patches and seals the utilities dependency tree; locale selection binds its receipt hash. */
export function prepareUtilitiesSource(): OwnedLocaleSource {
  const expectedInputs = inputs();
  if (existsSync(utilitiesSource)) {
    const receipt: unknown = JSON.parse(
      readFileSync(resolve(utilitiesSource, "waffle-source.json"), "utf8"),
    );
    assert.deepEqual(
      receipt,
      {
        revision: utilitiesRevision,
        inputs: expectedInputs,
        files: ownedLocaleSourceIdentity(utilitiesSource),
      },
      "Patched utilities source changed; remove the owned generated source before preparing again",
    );
    return sealed();
  }
  const source = upstreamSource();
  assert.equal(git(source, ["rev-parse", "HEAD"]).trim(), utilitiesRevision);
  mkdirSync(dirname(utilitiesSource), { recursive: true });
  const temporary = mkdtempSync(resolve(dirname(utilitiesSource), ".utilities-"));
  try {
    materialize(source, temporary);
    const receipt = {
      revision: utilitiesRevision,
      inputs: expectedInputs,
      files: ownedLocaleSourceIdentity(temporary),
    };
    writeFileSync(
      resolve(temporary, "waffle-source.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
    renameSync(temporary, utilitiesSource);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return sealed();
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename))
  prepareUtilitiesSource();
