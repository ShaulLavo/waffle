import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NETWORK_ASSETS } from "./build-network.js";
import { assertWasiLibcBuildInputs, wasiLibcBuildInputs } from "./package-inputs.js";

const packageRoot = resolve(import.meta.dir, "..");
const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-"));
const archiveDirectory = join(scratch, "archive");
const extractDirectory = join(scratch, "extract");
const consumerDirectory = join(scratch, "consumer");

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected package mapping");
  return value;
}

function verifyExportTargets(root: string, entry: Record<string, unknown>): void {
  for (const target of Object.values(entry)) {
    if (typeof target !== "string" || !target.startsWith("./"))
      throw new Error("invalid export target");
    if (!existsSync(join(root, target))) throw new Error(`archive is missing export ${target}`);
  }
}

async function packRuntime(): Promise<string> {
  await mkdir(archiveDirectory);
  execFileSync("bun", ["pm", "pack", "--destination", archiveDirectory], {
    cwd: packageRoot,
    stdio: "pipe",
  });
  const archives = (await readdir(archiveDirectory)).filter((entry) => entry.endsWith(".tgz"));
  if (archives.length !== 1)
    throw new Error(`expected one package archive, found ${archives.length}`);
  return join(archiveDirectory, archives[0]!);
}

async function run(): Promise<void> {
  await Promise.all([mkdir(extractDirectory), mkdir(consumerDirectory)]);
  const retained = process.argv[2];
  const archive = retained ? resolve(retained) : await packRuntime();
  execFileSync("tar", ["-xzf", archive, "-C", extractDirectory], { stdio: "pipe" });
  const packedRoot = join(extractDirectory, "package");
  // Test files, the tests/ directory and GPU code-generation inputs are never loaded by a consumer.
  const listing = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n");
  const unwanted = listing.filter(
    (entry) =>
      entry.endsWith(".test.ts") ||
      entry.startsWith("package/tests/") ||
      entry === "package/browser/gpu/upstream/webgpu.h" ||
      entry === "package/browser/gpu/upstream/webgpu.yml" ||
      entry === "package/browser/gpu/stream.json" ||
      entry === "package/browser/gpu/method-coverage.json",
  );
  if (unwanted.length > 0) throw new Error(`package includes ${unwanted.slice(0, 5).join(", ")}`);
  const required = [
    "package.json",
    "LICENSE",
    "LICENSES/Apache-2.0.txt",
    "index.ts",
    "dist/index.js",
    "link/relay.ts",
    "dist/link/relay.js",
    "group/state.ts",
    "dist/group/state.js",
    "vfs/index.ts",
    "dist/vfs/index.js",
    "browser/worker.ts",
    "browser/worker/memory.ts",
    "dist/browser/worker/memory.js",
    "browser/worker/process-bindings.ts",
    "dist/browser/worker/process-bindings.js",
    "browser/worker/stdio.ts",
    "dist/browser/worker/stdio.js",
    "browser/net/network.wasm",
    "dist/browser/net/network.wasm",
  ].concat(
    wasiLibcBuildInputs,
    NETWORK_ASSETS.flatMap((asset) => [`browser/net/${asset}`, `dist/browser/net/${asset}`]),
    [
      "browser/net/network.buffer.d.ts",
      "tooling/network-translator/package.json",
      "tooling/network-translator/bun.lock",
    ],
  );
  for (const path of required) {
    if (!existsSync(join(packedRoot, path))) throw new Error(`archive is missing ${path}`);
  }
  if (!(await readFile(join(packedRoot, "LICENSE"), "utf8")).startsWith("MIT License"))
    throw new Error("archive has the wrong MIT license");
  if (
    !(await readFile(join(packedRoot, "LICENSES/Apache-2.0.txt"), "utf8")).includes(
      "Apache License",
    )
  )
    throw new Error("archive has the wrong upstream license notice");
  assertWasiLibcBuildInputs(packedRoot);
  for (const patch of wasiLibcBuildInputs.slice(1)) {
    const sourcePatch = await readFile(join(packageRoot, patch));
    const packedPatch = await readFile(join(packedRoot, patch));
    if (!sourcePatch.equals(packedPatch)) throw new Error(`archive changed ${patch} bytes`);
  }
  await writeFile(
    join(consumerDirectory, "package.json"),
    JSON.stringify({
      name: "waffle-tarball-consumer",
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}`, vite: "8.3.4" },
    }) + "\n",
  );
  execFileSync(
    "bun",
    ["install", "--no-progress", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"],
    {
      cwd: consumerDirectory,
      stdio: "pipe",
    },
  );
  assertWasiLibcBuildInputs(join(consumerDirectory, "node_modules/@waffle-os/runtime"));
  await isolatedPlaywrightConsumer(archive);
  await pageRunnerConsumer(consumerDirectory);
  await frameworkConsumer(consumerDirectory, "packed");
  await sourceInstallParity(packedRoot);
  await networkInstallParity(packedRoot);
  const metadata = record(JSON.parse(await readFile(join(packedRoot, "package.json"), "utf8")));
  const peers = record(metadata.peerDependencies);
  const peerMeta = record(record(metadata.peerDependenciesMeta).playwright);
  if (typeof peers.playwright !== "string" || peerMeta.optional !== true)
    throw new Error("packed Playwright peer must be optional");
  const exports = record(metadata.exports);
  const nodeSpecifiers: string[] = [];
  for (const [key, target] of Object.entries(exports)) {
    const entry = record(target);
    verifyExportTargets(packedRoot, entry);
    if (typeof entry.node === "string")
      nodeSpecifiers.push(key === "." ? "@waffle-os/runtime" : `@waffle-os/runtime${key.slice(1)}`);
  }
  const nodeScript = `
    for (const specifier of ${JSON.stringify(nodeSpecifiers)}) await import(specifier);
    const { createRuntime } = await import("@waffle-os/runtime");
    if (typeof createRuntime !== "function") throw new Error("packed runtime entry failed");
    for (const removed of ["runtime", "fs", "command", "browser/shared-fs"]) {
      try {
        await import("@waffle-os/runtime/" + removed);
        throw new Error("packed package exposes removed subpath " + removed);
      } catch (error) {
        if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
      }
    }
    const link = await import("@waffle-os/runtime/adapter/host");
    if (link.adoptLinkPlan !== link.PreparedLinkPlan.adopt || link.prepareLinkPlan !== link.PreparedLinkPlan.prepare)
      throw new Error("packed link exports changed");
    if ("toSource" in link.PreparedLinkPlan.prototype) throw new Error("legacy link transport remains");
    const protocol = await import("@waffle-os/runtime/adapter/net");
    for (const name of ["OK", "TCP_PENDING", "AGAIN", "BADF", "ERROR", "UNSUPPORTED", "CONN_BASE", "FETCH_WINDOW", "MAX_RECORD"])
      if (typeof protocol[name] !== "number") throw new Error("missing packed network protocol constant " + name);
    const { loadBufferNetworkModule } = await import("./node_modules/@waffle-os/runtime/dist/browser/net/buffer-module.js");
    const buffer = (await loadBufferNetworkModule()).create();
    try { if (buffer.call("net_pair") < 1) throw Error("packed translated dynamic import failed"); } finally { buffer.dispose(); }
    const { loadNetworkModule } = await import("@waffle-os/runtime/network");
    const network = (await loadNetworkModule()).create();
    try { if (network.call("net_listen", 40, 23456) !== 23456) throw new Error("packed network failed"); }
    finally { network.dispose(); }
  `;
  execFileSync("node", ["--input-type=module", "--eval", nodeScript], {
    cwd: consumerDirectory,
    stdio: "pipe",
  });
  execFileSync(
    "bun",
    [
      "-e",
      'await import("@waffle-os/runtime"); await import("@waffle-os/runtime/adapter/worker");',
    ],
    {
      cwd: consumerDirectory,
      stdio: "pipe",
    },
  );
  await mkdir(join(consumerDirectory, "src"));
  await writeFile(
    join(consumerDirectory, "vite.config.ts"),
    'import { waffle } from "@waffle-os/runtime/vite";\nexport default { plugins: [waffle()] };\n',
  );
  await writeFile(
    join(consumerDirectory, "index.html"),
    '<script type="module" src="/src/main.ts"></script>\n',
  );
  await writeFile(
    join(consumerDirectory, "src/main.ts"),
    [
      'import { createRuntime } from "@waffle-os/runtime";',
      'import { defineProgramPackage } from "@waffle-os/runtime/programs";',
      'const program = defineProgramPackage({ name: "smoke", programs: [{ path: "/bin/test", source: async () => new Uint8Array() }] });',
      "const runtime = createRuntime({ programs: { onDemand: [program] } });",
      'try { await runtime.filesystem.writeFile("/hello", "world"); } finally { await runtime.dispose(); }',
    ].join("\n"),
  );
  execFileSync("bun", ["run", "vite", "build", "--outDir", join(scratch, "vite-dist")], {
    cwd: consumerDirectory,
    stdio: "pipe",
  });
}

function consumerCommand(directory: string, command: string, args: string[]): void {
  execFileSync(command, args, {
    cwd: directory,
    stdio: "pipe",
    env: {
      ...process.env,
      NODE_PATH: "",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      WAFFLE_NETWORK_PREBUILT: "1",
    },
  });
}
const pageRunnerScript = `
  import { nativeMain, ownedDatabase } from "@waffle-os/runtime/testing/page-runner";
  import { isHostedPage } from "@waffle-os/runtime/testing/page-runner/page";
  import { readdir } from "node:fs/promises";
  import { join, resolve } from "node:path";
  if (isHostedPage()) throw new Error("page import accessed a hosted window");
  for (const [specifier, suffix] of [
    ["@waffle-os/runtime/testing/page-runner", "/testing/page-runner/consumer.ts"],
    ["@waffle-os/runtime/testing/page-runner/page", "/testing/page-runner/consumer-page.ts"],
  ]) {
    const path = import.meta.resolve(specifier);
    if (!path.endsWith(suffix) || !path.includes("/node_modules/@waffle-os/runtime/")) throw new Error("wrong installed source entry " + path);
  }
  let playwright;
  try { playwright = import.meta.resolve("playwright"); } catch {}
  if (playwright) throw new Error("Playwright leaked into no-Playwright consumer: " + playwright);
  const resultPath = resolve("native-result.json");
  const adapter = {
    suite: "installed-consumer",
    inventory() { throw new Error("precondition allocated inventory"); },
    assets() { throw new Error("precondition allocated assets"); },
    budgets() { throw new Error("precondition allocated budgets"); },
    policy: { allocation: ownedDatabase("installed"), listIds() { return []; }, requireResult: true, check() {} },
  };
  if (await nativeMain(adapter, ["--result", resultPath]) !== 3) throw new Error("wrong native precondition");
  const result = await Bun.file(resultPath).json();
  if (result.suite !== adapter.suite || result.exit !== 3) throw new Error("wrong precondition result");
  if ((await readdir(".")).some(name => name.startsWith("w-pr-"))) throw new Error("native allocated scratch");
  const built = await Bun.build({ entrypoints: [resolve("page.ts")], target: "browser", metafile: true });
  if (!built.success || !built.metafile) throw new Error("installed page build failed");
  for (const path of Object.keys(built.metafile.inputs)) {
    if (path.startsWith("node:") || /playwright|network-relay|native-peer|browser-runner-lifecycle|storage-browser|host-storage-control|\\/(core|fs|proc|browser|network)\\//.test(path)) throw new Error("installed page graph leak " + path);
    if (!resolve(path).startsWith(process.cwd() + "/")) throw new Error("checkout dependency leak " + path);
  }
`;
const adapterTypes = `
import { runPageSuite, nativeMain, ownedDatabase, type SuiteAdapter, type NativeOptions, type PreparationContext, type Driver, type DriverPressControl, type HostKey, type HostCase, type AssetHoldCallback, type HeldAssetRequest, type HostPeer, type SuiteCase, type HostVerdict, type HostWorker, type HostRequestCallback } from "@waffle-os/runtime/testing/page-runner";
import { isHostedPage, startPage, cleanupStorage, type PageSuite, type HostPageRun } from "@waffle-os/runtime/testing/page-runner/page";
const adapter: SuiteAdapter<{ databaseName: string }> = {
  suite: "consumer-types",
  inventory: () => [{ id: "consumer", label: "default", request: run => ({ databaseName: \`consumer-\${run}\` }) }],
  policy: { listIds: () => ["consumer"], requireResult: true, allocation: ownedDatabase("consumer"), check() {} },
  assets: async ({ scratch, signal }: PreparationContext) => {
    signal.throwIfAborted();
    return { "/current/page.js": Bun.file(scratch + "/current/page.js") };
  },
  page: { path: "/current/", script: "/current/page.js" }, resultWaitMs: 90_000,
  budgets: () => ({ hello: 20_000, heartbeat: 10_000, case: 120_000, group: 120_000, run: 120_000 }),
};
const hostCase: SuiteCase<{ databaseName: string }> = {
  id: "host", label: "host case", request: run => ({ databaseName: run }),
  observation: "workers-and-requests",
  drive: async (host: HostCase) => {
    const workers: readonly HostWorker[] = await host.workers();
    const requestCallback: HostRequestCallback = url => { new URL(url); };
    const drain: () => Promise<void> = host.onRequest(requestCallback);
    await drain();
    // @ts-expect-error Worker URLs are not part of the minimal observation contract
    workers[0]?.url();
    // @ts-expect-error Inspector engine identifiers are private
    workers[0]?.workerId;
    host.signal.throwIfAborted();
    const remaining = host.remainingMs();
    const callback: AssetHoldCallback = async (request: HeldAssetRequest) => {
      await request.continue();
      // @ts-expect-error continuation cannot change original response
      request.continue({ body: "replacement" });
      // @ts-expect-error callback has no HTTP authority
      void request.headers;
    };
    host.holdAsset("/programs/shell-engine.wasm", callback);
    // @ts-expect-error response replacement is not supported
    host.holdAsset("/programs/test-guest.wasm", async () => new Response("replacement"));
    const key: HostKey = "Enter";
    const pressed: Promise<void> = host.press(key);
    await pressed;
    await host.press("Home");
    await host.press("ArrowUp");
    await host.press("ArrowRight");
    // @ts-expect-error shortcuts are not host keys
    host.press("Control+c");
    // @ts-expect-error arbitrary actions are not host keys
    host.press({ actions: [] });
    // @ts-expect-error text insertion is a separate unsupported capability
    host.insertText("text");
    // @ts-expect-error options cannot widen the four-key contract
    host.press("Enter", { modifiers: ["Shift"] });
    await host.script("window.fixture = 1;");
    await host.task("await Promise.resolve();");
    const peer = await host.openPeer();
    await peer.script("return null");
    await peer.task("await Promise.resolve()");
    const successor = await peer.reload();
    await successor.close();
    // @ts-expect-error raw driver authority is private
    host.driver;
    // @ts-expect-error peer identity is host-owned
    peer.generation = 4;
    // @ts-expect-error no raw handle selection
    peer.selectWindow("caller");
    // @ts-expect-error caller IDs cannot construct a peer capability
    const forged: HostPeer = { peer: "caller", generation: 0 };
    void forged;
    const database: Promise<string> = host.allocateDatabase("consumer");
    await database;
    await host.sleep(1);
    return { remaining };
  },
};
const hostAdapter: SuiteAdapter<{ databaseName: string }> = {
  ...adapter, inventory: () => [hostCase],
  budgets: () => ({ hello: 20_000, heartbeat: 10_000, case: 60_000, operation: 15_000, teardown: 60_000, caseDocument: 150_000, group: 90_000, run: 2_160_000 }),
};
const hostRun: HostPageRun<{ databaseName: string }> = {
  kind: "host", peer: async (request, allocate) => { await allocate({ kind: "indexeddb", name: request.databaseName }); }, teardown: async (request, verdict: HostVerdict) => ({ name: request.databaseName, status: verdict.status }),
};
const hostSuite: PageSuite<{ databaseName: string }> = {
  list: async () => ({ ids: [hostCase.id] }), run: hostRun, finish: async ledger => ledger.slice(),
};
export { hostAdapter, hostSuite };
export function customDriver(driver: Driver): Driver {
  return {
    press: (key: HostKey, control: DriverPressControl) => driver.press(key, control),
    start: signal => driver.start(signal),
    navigate: (url, signal) => driver.navigate(url, signal),
    createWindow: signal => driver.createWindow(signal),
    selectWindow: (handle, signal) => driver.selectWindow(handle, signal),
    reloadWindow: signal => driver.reloadWindow(signal),
    closeWindow: signal => driver.closeWindow(signal),
    handle: signal => driver.handle(signal),
    handles: signal => driver.handles(signal),
    url: signal => driver.url(signal),
    script: (source, signal) => driver.script(source, signal),
    stop: () => driver.stop(),
    get uncertain() { return driver.uncertain; },
  };
}

const options: NativeOptions = { startedAt: performance.now(), port: "ephemeral", signal: new AbortController().signal, scratchRoot: "/configured/scratch" };
const declared: SuiteAdapter<null> = {
  ...adapter, inventory: () => [{ id: "consumer", label: "worker", request: () => null }],
  serviceWorker: { caseId: "consumer", script: "/worker.js" },
  fixture: { caseId: "consumer", create: () => ({
    start: async ({ origin, signal, scratch, run }) => [{ path: "/config", get: async ({ signal: requestSignal }) => { signal.throwIfAborted(); requestSignal.throwIfAborted(); return { origin, scratch, run }; } }],
    close: async () => {},
  }) },
};
export { declared };
const durable: import("@waffle-os/runtime/testing/page-runner").StorageEntry = { kind: "service-worker", name: "http://localhost/scope/", clientURL: "http://localhost/scope/client", scriptURL: "http://localhost/sw.js" };
void durable;
const suite: PageSuite<{ databaseName: string }> = {
  list: async () => ({ ids: ["consumer"] }),
  run: async (request, allocate, context) => {
    await allocate({ kind: "indexeddb", name: request.databaseName });
    if (context.serviceWorker) {
      const registration = await context.serviceWorker.register();
      context.serviceWorker.controls(registration, navigator.serviceWorker.controller);
      await context.serviceWorker.unregister(registration);
    }
    await context.fetchFixture("/config");
    return { ok: true };
  },
  finish: ledger => cleanupStorage(ledger),
};
if (isHostedPage()) startPage(suite);
export async function run(factory: (scratch: string) => Driver) {
  await nativeMain(adapter, ["--result", "/absolute/result.json"], options);
  return runPageSuite(adapter, factory, { resultPath: "/absolute/result.json", ...options });
}
`;
async function isolatedPlaywrightConsumer(archive: string): Promise<void> {
  const directory = join(scratch, "isolated-consumer");
  await mkdir(directory);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "waffle-isolated-consumer",
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}`, playwright: "1.64.1" },
      devDependencies: { typescript: "7.0.2", "@types/bun": "1.4.4" },
    }),
  );
  await writeFile(
    join(directory, "bunfig.toml"),
    '[install]\nlinker = "isolated"\nglobalStore = true\n',
  );
  await writeFile(
    join(directory, "driver.ts"),
    'import { PlaywrightDriver } from "@waffle-os/runtime/testing/page-runner/playwright";\nvoid PlaywrightDriver;\n',
  );
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: "ES2023",
        module: "ESNext",
        moduleResolution: "bundler",
        types: ["bun"],
        lib: ["ES2023", "DOM", "DOM.Iterable"],
      },
      files: ["driver.ts"],
    }),
  );
  consumerCommand(directory, "bun", [
    "install",
    "--no-progress",
    "--ignore-scripts",
    "--linker=isolated",
  ]);
  consumerCommand(directory, "bun", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]);
  consumerCommand(directory, "bun", ["driver.ts"]);
}
async function pageRunnerConsumer(directory: string): Promise<void> {
  await writeFile(
    join(directory, "page.ts"),
    'export { isHostedPage, startPage, cleanupStorage } from "@waffle-os/runtime/testing/page-runner/page";',
  );
  await writeFile(join(directory, "page-runner.ts"), pageRunnerScript);
  consumerCommand(directory, "bun", ["page-runner.ts"]);
  consumerCommand(directory, "node", [
    "--input-type=module",
    "--eval",
    `
    for (const path of ["@waffle-os/runtime/testing/page-runner", "@waffle-os/runtime/testing/page-runner/page", "@waffle-os/runtime/testing/page-runner/playwright"]) {
      try { await import(path); throw new Error("Node accepted Bun-only entry " + path); }
      catch (error) { if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; }
    }
  `,
  ]);
  const manifestPath = join(directory, "package.json");
  const manifest = record(JSON.parse(await readFile(manifestPath, "utf8")));
  manifest.devDependencies = { playwright: "1.64.1", typescript: "7.0.2", "@types/bun": "1.4.4" };
  await writeFile(manifestPath, JSON.stringify(manifest));
  consumerCommand(directory, "bun", [
    "install",
    "--no-progress",
    "--ignore-scripts",
    "--linker=hoisted",
    "--backend=copyfile",
  ]);
  consumerCommand(directory, "bun", [
    "-e",
    `
    import { PlaywrightDriver } from "@waffle-os/runtime/testing/page-runner/playwright";
    const path = Bun.fileURLToPath(import.meta.resolve("playwright"));
    if (!path.startsWith(process.cwd() + "/node_modules/")) throw new Error("Playwright ancestor leak " + path);
    if (typeof PlaywrightDriver !== "function") throw new Error("missing explicit driver");
  `,
  ]);
  // The tarball has no tests/ directory, so every exported helper must load on its own.
  const installedManifest = record(
    JSON.parse(
      await readFile(join(directory, "node_modules/@waffle-os/runtime/package.json"), "utf8"),
    ),
  );
  const helperSpecifiers = Object.keys(record(installedManifest.exports))
    .filter((key) => key.startsWith("./testing/"))
    .map((key) => `@waffle-os/runtime${key.slice(1)}`);
  consumerCommand(directory, "bun", [
    "--eval",
    `
    Bun.env.PLAYWRIGHT_BROWSERS_PATH = ${JSON.stringify(join(directory, "no-browser-binaries"))};
    for (const specifier of ${JSON.stringify(helperSpecifiers)}) await import(specifier);
    `,
  ]);
  await writeFile(
    join(directory, "cleanup-errors.ts"),
    await readFile(join(import.meta.dir, "fixtures/page-runner-error-consumer.ts")),
  );
  consumerCommand(directory, "bun", ["cleanup-errors.ts"]);
  await writeFile(join(directory, "adapter.ts"), adapterTypes);
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        noEmit: true,
        skipLibCheck: true,
        target: "ES2023",
        module: "ESNext",
        moduleResolution: "bundler",
        types: ["bun"],
        lib: ["ES2023", "DOM", "DOM.Iterable"],
      },
      include: ["adapter.ts", "page.ts"],
    }),
  );
  consumerCommand(directory, "bun", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]);
}
const bootstrapLookupScript = `
  import { createFrameworkHost } from "@waffle-os/runtime/testing/page-runner/framework";
  import { mkdir, readFile } from "node:fs/promises";
  import { join } from "node:path";
  import { fileURLToPath } from "node:url";
  const scratch = join(process.cwd(), "bootstrap-lookup-scratch");
  await mkdir(scratch, { recursive: true });
  process.env.STORAGE_SCRATCH_ROOT = scratch;
  const host = createFrameworkHost({
    suite: "installed-bootstrap",
    native: { udid: "not-launched" },
    expected: [{ file: "synthetic.ts", fullName: "case", sourceKey: "case:1", timeoutMs: 15000, retries: 0 }],
    scope: { kind: "root-selection", command: "test:browser", files: ["synthetic.ts"] },
    resultPath: join(scratch, "result.json"),
  });
  host.mount({ stack: [], use() {} });
  const installed = import.meta.resolve("@waffle-os/runtime/testing/page-runner/framework");
  const packageRoot = fileURLToPath(installed).replace(/\\/(?:dist\\/)?testing\\/page-runner\\/framework\\.(?:js|ts)$/, "");
  const bootstrap = (await readFile(join(packageRoot, "dist/testing/page-runner/framework-bootstrap.js"), "utf8")).replaceAll("</script", "<\\\\/script");
  let html = "";
  await host.run(async (registerClose) => {
    registerClose(async () => {});
    html = host.instrumentDocument({ kind: "tester", url: "http://fixture/tester", html: "<head></head>" });
    return { status: "interrupted", errors: ["bootstrap lookup smoke"] };
  });
  if (!html.startsWith("<head><script>window.__waffleFrameworkConfiguration=")) throw new Error("bootstrap configuration was not injected");
  if (bootstrap.length < 1000 || !html.includes(bootstrap)) throw new Error("installed bootstrap script was not injected");
`;
async function frameworkConsumer(directory: string, phase: string): Promise<void> {
  consumerCommand(directory, "node", [
    "--input-type=module",
    "--eval",
    `
    import { createFrameworkHost } from "@waffle-os/runtime/testing/page-runner/framework";
    import { getFrameworkObservation } from "@waffle-os/runtime/testing/page-runner/framework-page";
    if (typeof createFrameworkHost !== "function" || getFrameworkObservation() !== undefined) throw new Error("bad Node framework entry");
    const entry = import.meta.resolve("@waffle-os/runtime/testing/page-runner/framework");
    if (!entry.endsWith("/node_modules/@waffle-os/runtime/dist/testing/page-runner/framework.js")) throw new Error("Node did not resolve prepared installed JavaScript");
  `,
  ]);
  // instrumentDocument walks up from the installed host file to the prepared bootstrap script.
  await writeFile(join(directory, "bootstrap-lookup.mjs"), bootstrapLookupScript);
  for (const runtime of ["node", "bun"])
    consumerCommand(directory, runtime, ["bootstrap-lookup.mjs"]);
  await writeFile(
    join(directory, "framework-page.ts"),
    'export { getFrameworkObservation } from "@waffle-os/runtime/testing/page-runner/framework-page";',
  );
  consumerCommand(directory, "bun", [
    "--eval",
    `
    const build = await Bun.build({ entrypoints: ["./framework-page.ts"], target: "browser", metafile: true });
    if (!build.success || !build.metafile) throw new Error("framework browser graph failed");
    for (const path of Object.keys(build.metafile.inputs)) {
      if (/node:|playwright|safari-driver|framework-host|\\/(core|fs|proc|browser|network)\\//.test(path)) throw new Error("framework browser graph leak " + path);
      if (!require("node:path").resolve(path).startsWith(process.cwd() + "/")) throw new Error("framework checkout dependency leak");
    }
  `,
  ]);
  const manifestPath = join(directory, "package.json");
  const manifest = record(JSON.parse(await readFile(manifestPath, "utf8")));
  manifest.devDependencies = {
    ...record(manifest.devDependencies),
    "@vitest/browser": "5.0.2",
    "@vitest/browser-webdriverio": "5.0.0",
    vitest: "5.0.2",
    webdriverio: "9.29.1",
    undici: "6.29.1",
  };
  await writeFile(manifestPath, JSON.stringify(manifest));
  consumerCommand(directory, "bun", [
    "install",
    "--ignore-scripts",
    "--linker=hoisted",
    "--backend=copyfile",
  ]);
  await writeFile(
    join(directory, "framework-installed.ts"),
    await readFile(join(packageRoot, "tests/page-runner/framework-controls/installed.ts")),
  );
  await writeFile(
    join(directory, "framework-tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        noEmit: true,
        skipLibCheck: true,
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        resolveJsonModule: true,
        types: ["node"],
        lib: ["ES2024", "DOM", "DOM.Iterable"],
      },
      include: ["framework-installed.ts", "framework-page.ts"],
    }),
  );
  consumerCommand(directory, "bun", [
    "node_modules/typescript/bin/tsc",
    "-p",
    "framework-tsconfig.json",
  ]);
  for (const mode of ["unowned", "expired", "revoked", "malformed", "wrong-capabilities"]) {
    execFileSync("node", ["--experimental-strip-types", "framework-installed.ts"], {
      cwd: directory,
      stdio: "pipe",
      timeout: 55000,
      env: { ...process.env, NODE_PATH: "", W3_MODE: mode },
    });
    console.log(`waffle installed framework ${phase} ${mode}: checked finite abort`);
  }
}
async function sourceInstallParity(packedRoot: string): Promise<void> {
  const source = join(scratch, "source-package"),
    consumer = join(scratch, "source-consumer");
  await cp(packedRoot, source, {
    recursive: true,
    filter: (path) => path !== join(packedRoot, "dist"),
  });
  consumerCommand(source, "bun", ["prepare.ts"]);
  await mkdir(consumer);
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "waffle-source-consumer",
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${source}` },
      trustedDependencies: ["@waffle-os/runtime"],
    }),
  );
  consumerCommand(consumer, "bun", [
    "install",
    "--production",
    "--no-progress",
    "--linker=hoisted",
    "--backend=copyfile",
  ]);
  const installed = join(consumer, "node_modules/@waffle-os/runtime");
  if (!existsSync(join(installed, "dist/index.js")))
    throw new Error("source preparation did not emit Node entries");
  if (!existsSync(join(installed, "dist/testing/page-runner/framework.js")))
    throw new Error("source preparation did not emit the framework host");
  const prepared = join(scratch, "source-prepared-node");
  await rename(join(installed, "dist"), prepared);
  // Remove prepared output to prove all three testing entries use their source targets.
  await pageRunnerConsumer(consumer);
  // Installing explicit tooling can recopy prepared source files. W1 already ran without them.
  await rm(join(installed, "dist"), { recursive: true, force: true });
  await rename(prepared, join(installed, "dist"));
  await frameworkConsumer(consumer, "source");
}

async function networkInstallParity(packedRoot: string): Promise<void> {
  const noTools = join(scratch, "empty-tools");
  const prepared = join(scratch, "prepared-offline");
  await cp(packedRoot, prepared, { recursive: true });
  execFileSync(process.execPath, ["prepare.ts"], {
    cwd: prepared,
    stdio: "pipe",
    env: {
      ...process.env,
      WAFFLE_NETWORK_PREBUILT: "1",
      WAFFLE_TOOL_CACHE: noTools,
      npm_config_registry: "http://127.0.0.1:1",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
    },
  });
  if (existsSync(noTools)) throw Error("prepared archive provisioned compiler tools");
  console.log("network install: prepared archive verified offline without compiler tools");
}

try {
  await run();
  console.log("waffle tarball smoke: pass");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
