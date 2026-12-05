import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  type WasiBuildOptions,
  type WasiGuestVerification,
} from "../../../tools/program-build-tools.ts";
import {
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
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
  for (const notice of sourceLock.upstream.bundled.oniguruma.sourceNotices) {
    assert.equal(
      sha256(readFileSync(resolve(packageRoot, "licenses", notice.fileName))),
      notice.sha256,
      notice.fileName,
    );
  }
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

test("build recipe compiles upstream jq with shared K2 command-cwd startup and bounded WASI flags", async () => {
  const invocations: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }> = [];
  const verified: Array<{ path: string; options: WasiGuestVerification | undefined }> = [];
  const configOptions: Array<WasiBuildOptions | undefined> = [];
  const envOptions: Array<WasiBuildOptions | undefined> = [];
  const commandCwdObject = "/sysroot/lib/wasm32-wasip1/waffle-command-cwd.o";
  await buildJq({
    prepare: async () => {},
    execute: (command, args, options) => {
      invocations.push({ command, args, cwd: options.cwd, env: options.env });
    },
    environment: (_recipe, _target, options) => {
      envOptions.push(options);
      return { INHERITED: "yes" };
    },
    configuration: (_recipe, options) => {
      configOptions.push(options);
      return {
        sdk: "/sdk",
        builder: "/builder",
        directory: "/cache",
        sysroot: "/sysroot",
        linker: "/sdk/bin/clang",
        commandCwdObject,
        cFlags: expectedSjljCompileFlags,
        cLinkFlags: (options?.commandCwd ? [commandCwdObject] : []).concat(expectedSjljLinkFlags),
        rustflags: [],
        identity: "test",
      };
    },
    verifier: (path, options) => verified.push({ path, options }),
  });
  assert.deepEqual(configOptions, [{ commandCwd: true }]);
  assert.deepEqual(envOptions, [{ commandCwd: true }]);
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
  assert.match(ldflags, /--no-wasm-opt\b/);
  assert.ok(ldflags.includes(`-Wl,--max-memory=${jqWasiMaxMemoryBytes}`));
  assert.ok(ldflags.includes(`-Wl,-z,stack-size=${jqWasiStackSizeBytes}`));
  assert.ok(ldflags.includes("-lwasi-emulated-signal"));
  assert.ok(ldflags.includes(`-Wl,${commandCwdObject}`));
  assert.ok(cflags.includes(expectedSjljCompileFlags.join(" ")));
  assert.ok(ldflags.includes(expectedSjljLinkFlags.join(" ")));
  const make = invocations[1];
  assert.ok(make);
  assert.equal(make.command, "make");
  assert.equal(make.args[0], "-C");
  assert.equal(verified.length, 1);
  assert.ok(verified[0]?.path.endsWith("/jq"));
  assert.deepEqual(verified[0]?.options, { sdk: "/sdk", commandCwd: "shared" });
  assert.ok(canonicalConfigOptionsLine.includes("--with-oniguruma=builtin"));
  assert.ok(!canonicalConfigOptionsLine.includes("/sysroot"));
});
