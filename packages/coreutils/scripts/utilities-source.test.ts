import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { utilityNames } from "./programs.ts";
import provenance from "../provenance/utilities.source.json" with { type: "json" };

const packageRoot = resolve(import.meta.dirname, "..");
const crateRoot = resolve(packageRoot, "crates/utilities");
const revision = "07763857f6b9a547742a994b58aef0ccd036198b";

function text(path: string) {
  return readFileSync(path, "utf8");
}

test("utilities source stays a pinned isolated upstream leaf without bespoke cwd hooks", () => {
  const manifest = text(resolve(crateRoot, "Cargo.toml"));
  const lock = text(resolve(crateRoot, "Cargo.lock"));
  assert.match(manifest, /^\[workspace\]/m);
  assert.equal((manifest.match(new RegExp(revision, "g")) ?? []).length, 7);
  assert.match(
    lock,
    new RegExp(`source = "git\\+https://github\\.com/uutils/coreutils\\?rev=${revision}`),
  );
  assert.match(manifest, /\[patch\."https:\/\/github\.com\/uutils\/coreutils"\]/);
  assert.doesNotMatch(manifest, /uu_seq\s*=\s*\{\s*path\s*=/);

  for (const name of utilityNames) {
    const bin = text(resolve(crateRoot, `src/bin/${name}.rs`));
    assert.equal(
      bin,
      `#[path = "../stdio.rs"]\nmod stdio;\n\nmod upstream {\n    uucore::bin_inner!(uu_${name}, {\n        crate::stdio::finish("${name}");\n    });\n}\n\nfn main() {\n    stdio::initialize();\n    upstream::main();\n}\n`,
    );
    assert.match(manifest, new RegExp(`uu_${name}`));
    assert.doesNotMatch(bin, /runtime_proc|set_current_dir|env::var/);
  }

  const stdio = text(resolve(crateRoot, "src/stdio.rs"));
  assert.match(stdio, /__wrap___wasi_fd_write/);
  assert.match(stdio, /waffle_stdin_init_errno/);
  assert.doesNotMatch(stdio, /runtime_proc|set_current_dir|env::var/);

  const patchPath = resolve(packageRoot, provenance.dependencyPatch.path);
  const patchBytes = readFileSync(patchPath);
  assert.equal(
    createHash("sha256").update(patchBytes).digest("hex"),
    provenance.dependencyPatch.sha256,
  );
  assert.doesNotMatch(
    patchBytes.toString("utf8"),
    /runtime_proc|set_current_dir|env::var\("PWD"\)/,
  );

  assert.equal(provenance.revision, revision);
  assert.deepEqual(provenance.utilities, utilityNames);
  assert.equal(provenance.license.spdx, "MIT");

  for (const obsolete of [
    "src/acceptance.rs",
    "src/tail.rs",
    "src/bin/cat.rs",
    "src/bin/mkdir.rs",
    "src/bin/seq.rs",
    "src/bin/tail.rs",
    "src/bin/head.rs",
    "tests/cooperative.rs",
  ]) {
    assert.equal(
      existsSync(resolve(packageRoot, obsolete)),
      false,
      `obsolete file remains: ${obsolete}`,
    );
  }
});
