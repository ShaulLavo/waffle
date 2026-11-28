import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  jqConfigureArgs,
  jqDepthMacros,
  jqWasiDepthLimit,
  jqWasiMaxMemoryBytes,
  jqWasiStackSizeBytes,
  packageRoot,
  source,
  sourceLock,
} from "./build-config.ts";
import { buildJq, canonicalConfigOptionsLine } from "./build-jq.ts";
import { jq } from "../src/index.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("upstream jq archive and license closure are immutably pinned", () => {
  assert.equal(sourceLock.upstream.name, "jq");
  assert.equal(sourceLock.upstream.version, "1.8.2");
  assert.equal(sourceLock.upstream.tag, "jq-1.8.2");
  assert.equal(sourceLock.upstream.revision, "34f7186b86743a083a589741b6cea95293524108");
  assert.equal(
    sourceLock.upstream.archive,
    "https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz",
  );
  assert.equal(
    sourceLock.upstream.archiveSha256,
    "71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af",
  );
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "LICENSE.jq"))),
    sourceLock.upstream.licenseSha256,
  );
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "licenses/oniguruma-COPYING.txt"))),
    sourceLock.upstream.bundled.oniguruma.licenseSha256,
  );
  const libc = JSON.parse(
    readFileSync(resolve(packageRoot, "licenses/wasi-libc.json"), "utf8"),
  ) as { files: Record<string, { sha256: string }> };
  assert.ok(Object.keys(libc.files).length > 0);
  for (const [fileName, entry] of Object.entries(libc.files)) {
    assert.equal(
      sha256(readFileSync(resolve(packageRoot, "licenses", fileName))),
      entry.sha256,
      fileName,
    );
  }
  for (const obsolete of [
    "LICENSE.jaq",
    "patches/jaq-wasi.patch",
    "scripts/build-jaq.ts",
    "scripts/jaq-source.test.ts",
    "licenses/defmt-parser-1.0.0",
    "licenses/hifijson-0.5.0",
  ]) {
    assert.equal(existsSync(resolve(packageRoot, obsolete)), false, `obsolete file: ${obsolete}`);
  }
});

test("catalog stays separately selectable and lazy", () => {
  assert.equal(jq.name, "jq");
  assert.equal(jq.programs.length, 1);
  assert.equal(jq.programs[0]?.path, "/usr/bin/jq");
  assert.deepEqual(jq.programs[0]?.aliases, ["/bin/jq"]);
  assert.ok(jq.programs[0]?.wasm instanceof URL);
  assert.equal(jq.pick("/bin/jq").programs[0], jq.programs[0]);
});

test("build recipe compiles upstream jq with bundled Oniguruma and bounded WASI flags", async () => {
  const invocations: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }> = [];
  const verified: string[] = [];
  await buildJq({
    prepare: async () => {},
    execute: (command, args, options) => {
      invocations.push({ command, args, cwd: options.cwd, env: options.env });
    },
    environment: () => ({ INHERITED: "yes" }),
    configuration: () => ({
      sdk: "/sdk",
      builder: "/builder",
      directory: "/cache",
      sysroot: "/sysroot",
      linker: "/sdk/bin/clang",
      rustflags: [],
      identity: "test",
    }),
    verifier: (path) => verified.push(path),
  });
  assert.equal(invocations.length, 2);
  const configure = invocations[0];
  assert.ok(configure);
  assert.equal(configure.command, resolve(source, "configure"));
  assert.deepEqual(configure.args, jqConfigureArgs);
  assert.equal(configure.env.INHERITED, "yes");
  assert.equal(configure.env.CC, "/sdk/bin/clang");
  assert.equal(configure.env.AR, "/sdk/bin/llvm-ar");
  assert.equal(configure.env.ARFLAGS, "crD");
  assert.equal(configure.env.SOURCE_DATE_EPOCH, "0");
  assert.equal(configure.env.LC_ALL, "C");
  assert.equal(configure.env.TZ, "UTC");
  const cflags = configure.env.CFLAGS ?? "";
  assert.match(cflags, /-Oz\b/);
  assert.match(cflags, /-D_WASI_EMULATED_SIGNAL\b/);
  assert.match(cflags, /-ffile-prefix-map=.*=jq-1\.8\.2/);
  for (const macro of jqDepthMacros) {
    assert.ok(cflags.includes(`-D${macro}=${jqWasiDepthLimit}`), `missing ${macro}`);
  }
  const ldflags = configure.env.LDFLAGS ?? "";
  assert.ok(ldflags.includes(`-Wl,--max-memory=${jqWasiMaxMemoryBytes}`));
  assert.ok(ldflags.includes(`-Wl,-z,stack-size=${jqWasiStackSizeBytes}`));
  assert.ok(ldflags.includes("-lwasi-emulated-signal"));
  const make = invocations[1];
  assert.ok(make);
  assert.equal(make.command, "make");
  assert.equal(make.args[0], "-C");
  assert.equal(verified.length, 1);
  assert.ok(verified[0]?.endsWith("/jq"));
  assert.ok(canonicalConfigOptionsLine.includes("--with-oniguruma=builtin"));
  assert.ok(!canonicalConfigOptionsLine.includes("/sysroot"));
});
