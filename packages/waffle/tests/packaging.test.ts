import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { cp, copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildNetwork, verifyNetwork, NETWORK_ASSETS } from "../tooling/build-network";
import { buildFrameworkBootstrap, buildNodeModules, rewriteNodeImports } from "../build";
import { assertWasiLibcBuildInputs } from "../tooling/package-inputs";
import { SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("Node emission rewrites import syntax, never matching strings, comments or regexes", async () => {
  const root = await mkdtemp(
    join(
      process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()),
      "bun-wasm-emission-",
    ),
  );
  try {
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "thing.with.dots.ts"), "export const value = 1;");
    await mkdir(join(root, "directory"));
    await writeFile(join(root, "directory", "index.ts"), "export const value = 1;");
    const code = `import { value } from './nested/thing.with.dots';
export { value as other } from "./nested/thing.with.dots.ts";
const later = import('./directory');
const ordinary = './nested/thing.with.dots';
const worker = new URL('./nested/thing.with.dots.ts', import.meta.url);
const spaced = new /* worker */ URL('./nested/thing.with.dots.ts', import /* module */ .meta.url,);
const payload = new URL('./nested/thing.with.dots.ts', location.href);
const quoted = "new URL('./keep.ts', import.meta.url)";
// import('./nested/thing.with.dots')
const pattern = /import('keep')/;`;
    const emitted = rewriteNodeImports(code, join(root, "index.ts"), root);
    expect(emitted).toContain('from "./nested/thing.with.dots.js"');
    expect(emitted).toContain('import("./directory/index.js")');
    expect(emitted).toContain('new URL("./nested/thing.with.dots.js", import.meta.url)');
    expect(emitted).toContain(
      'new /* worker */ URL("./nested/thing.with.dots.js", import /* module */ .meta.url,)',
    );
    expect(emitted).toContain("new URL('./nested/thing.with.dots.ts', location.href)");
    expect(emitted).toContain("new URL('./keep.ts', import.meta.url)");
    expect(emitted).toContain("const ordinary = './nested/thing.with.dots'");
    expect(emitted).toContain("// import('./nested/thing.with.dots')");
    expect(emitted).toContain("const pattern = /import('keep')/");
    expect(() => rewriteNodeImports("import './missing';", join(root, "index.ts"), root)).toThrow(
      "Cannot resolve",
    );
    expect(() => rewriteNodeImports("import '../outside';", join(root, "index.ts"), root)).toThrow(
      "outside package",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("framework browser controls prepare only their bootstrap in a clean output", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "framework-bootstrap-"));
  try {
    const source = fileURLToPath(new URL("../", import.meta.url));
    await buildFrameworkBootstrap(source, root);
    const output = join(root, "testing/page-runner/framework-bootstrap.js");
    const script = await Bun.file(output).text();
    expect(script).toContain("__waffleFrameworkConfiguration");
    expect(new Bun.Transpiler({ loader: "js" }).scanImports(script)).toEqual([]);
    expect(existsSync(join(root, "index.js"))).toBe(false);
    expect(existsSync(join(root, "browser/net/network.wasm"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("WASI libc package-input check rejects a missing patch", async () => {
  const root = await mkdtemp(
    join(
      process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()),
      "waffle-package-inputs-",
    ),
  );
  const packageRoot = fileURLToPath(new URL("../", import.meta.url));
  const builder = join(root, "scripts/build-wasi-libc.sh");
  try {
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(join(root, "patches/wasi-libc"), { recursive: true });
    expect(() => assertWasiLibcBuildInputs(packageRoot)).not.toThrow();
    await copyFile(join(packageRoot, "scripts/build-wasi-libc.sh"), builder);
    expect(() => assertWasiLibcBuildInputs(root)).toThrow("preopen-scan.patch");
    await copyFile(
      join(packageRoot, "patches/wasi-libc/preopen-scan.patch"),
      join(root, "patches/wasi-libc/preopen-scan.patch"),
    );
    expect(() => assertWasiLibcBuildInputs(root)).toThrow("command-cwd-startup.patch");
    await copyFile(
      join(packageRoot, "patches/wasi-libc/command-cwd-startup.patch"),
      join(root, "patches/wasi-libc/command-cwd-startup.patch"),
    );
    expect(() => assertWasiLibcBuildInputs(root)).toThrow("process-descriptors.patch");
    await copyFile(
      join(packageRoot, "patches/wasi-libc/process-descriptors.patch"),
      join(root, "patches/wasi-libc/process-descriptors.patch"),
    );
    expect(() => assertWasiLibcBuildInputs(root)).toThrow("signals.patch");
    await copyFile(
      join(packageRoot, "patches/wasi-libc/signals.patch"),
      join(root, "patches/wasi-libc/signals.patch"),
    );
    expect(() => assertWasiLibcBuildInputs(root)).toThrow("posix-modes.patch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepare emits the same network asset beside source and Node loaders", async () => {
  const source = await Bun.file(
    new URL("../browser/net/network.wasm", import.meta.url),
  ).arrayBuffer();
  const prepared = await Bun.file(
    new URL("../dist/browser/net/network.wasm", import.meta.url),
  ).arrayBuffer();
  expect(new Uint8Array(prepared)).toEqual(new Uint8Array(source));
});

async function networkFixture(): Promise<string> {
  const root = await mkdtemp(
    join(
      process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()),
      "waffle-network-package-",
    ),
  );
  const source = fileURLToPath(new URL("../", import.meta.url));
  try {
    await mkdir(join(root, "tooling"));
    await mkdir(join(root, "browser/net"), { recursive: true });
    for (const path of [
      "Cargo.toml",
      "Cargo.lock",
      "rust-toolchain.toml",
      "network",
      "tooling/build-network.ts",
      "tooling/network-growth.ts",
      "tooling/network-translator.ts",
      "tooling/network-translator",
      "browser/net/module.ts",
      "browser/net/owner.ts",
      "browser/net/buffer-module.ts",
      "browser/net/network.buffer.d.ts",
    ])
      await cp(join(source, path), join(root, path), { recursive: true });
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function seedNetwork(root: string): Promise<Uint8Array<ArrayBuffer>> {
  const source = fileURLToPath(new URL("../browser/net/", import.meta.url));
  for (const asset of NETWORK_ASSETS)
    await cp(join(source, asset), join(root, "browser/net", asset));
  const bytes = new Uint8Array(await Bun.file(join(source, "network.wasm")).arrayBuffer());
  return bytes;
}

async function forbidNetworkBuild(): Promise<never> {
  throw new Error("Cargo forbidden");
}

test("cached network artifact survives dist cleanup without calling Cargo", async () => {
  const root = await networkFixture();
  try {
    const bytes = await seedNetwork(root);
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "dist/stale"), "must disappear");
    await buildNodeModules(
      root,
      (path) => buildNetwork(path, forbidNetworkBuild),
      () => {},
    );
    expect(existsSync(join(root, "dist/stale"))).toBe(false);
    expect(existsSync(join(root, "dist/browser/net/module.js"))).toBe(true);
    expect(
      new Uint8Array(await Bun.file(join(root, "dist/browser/net/network.wasm")).arrayBuffer()),
    ).toEqual(bytes);
    await verifyNetwork(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("network build runs once when absent and rejects missing compiler output", async () => {
  const root = await networkFixture();
  let builds = 0;
  const missing = join(root, "missing.wasm");
  try {
    await expect(
      buildNetwork(root, async () => {
        builds++;
        return missing;
      }),
    ).rejects.toThrow(missing);
    expect(builds).toBe(1);
    expect(existsSync(join(root, "browser/net/network.input-hash"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("artifact verification rejects changed bytes and stale input without compiling", async () => {
  const root = await networkFixture();
  try {
    const bytes = await seedNetwork(root);
    await verifyNetwork(root);
    await writeFile(join(root, "browser/net/network.wasm"), bytes.slice(1));
    await expect(verifyNetwork(root)).rejects.toThrow("checksum");
    await seedNetwork(root);
    await writeFile(join(root, "network/src/queue.rs"), "changed input");
    await expect(verifyNetwork(root)).rejects.toThrow("input");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "generated network artifacts stay ignored and untracked",
  () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const paths = [
      "browser/net/network.wasm",
      "browser/net/network.input-hash",
      "browser/net/network.sha256",
      "browser/net/network.buffer.js",
      "browser/net/network.buffer.sha256",
      "browser/net/network.growth.json",
    ];
    expect(
      execFileSync("git", ["check-ignore"].concat(paths), { cwd: root, encoding: "utf8" })
        .trim()
        .split("\n"),
    ).toEqual(paths);
    expect(execFileSync("git", ["ls-files", "*.wasm"], { cwd: root, encoding: "utf8" })).toBe("");
  },
  testCap(2),
);

test("CI preparation fails rather than launching Cargo for a missing artifact", async () => {
  const root = await networkFixture();
  try {
    const module = new URL("../tooling/build-network.ts", import.meta.url).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { buildNetwork } from ${JSON.stringify(module)}; await buildNetwork(${JSON.stringify(root)});`,
      ],
      {
        env: { ...process.env, WAFFLE_NETWORK_PREBUILT: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const error = await new Response(child.stderr).text();
    expect(await child.exited).not.toBe(0);
    expect(error).toContain("Cargo and translation are forbidden in this job");
    expect(existsSync(join(root, "browser/net/network.wasm"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const damage of ["missing", "corrupt", "pin", "growth"]) {
  test(`prepare rejects ${damage} translated artifacts before deleting dist`, async () => {
    const root = await networkFixture();
    try {
      await seedNetwork(root);
      await mkdir(join(root, "dist"));
      await writeFile(join(root, "dist/sentinel"), "preserve");
      if (damage === "missing") await rm(join(root, "browser/net/network.buffer.js"));
      if (damage === "corrupt")
        await writeFile(join(root, "browser/net/network.buffer.js"), "corrupt");
      if (damage === "pin")
        await writeFile(join(root, "tooling/network-translator/package.json"), "changed pin");
      if (damage === "growth") await writeFile(join(root, "browser/net/network.growth.json"), "{}");
      await expect(
        buildNodeModules(
          root,
          (path) => buildNetwork(path, forbidNetworkBuild),
          () => {},
        ),
      ).rejects.toThrow();
      expect(await Bun.file(join(root, "dist/sentinel")).text()).toBe("preserve");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("generated network source retains Binaryen helper copyright and license attribution", async () => {
  const source = await Bun.file(
    new URL("../browser/net/network.buffer.js", import.meta.url),
  ).text();
  expect(source).toContain("Copyright 2015 WebAssembly Community Group participants");
  expect(source).toContain("Binaryen 132.0.0");
  expect(source).toContain("Apache-2.0; see LICENSES/Apache-2.0.txt");
});
