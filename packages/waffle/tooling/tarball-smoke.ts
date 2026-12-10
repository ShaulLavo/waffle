import { bootstrapLookupScript } from "./bootstrap-lookup-script.ts";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NETWORK_ASSETS } from "./build-network.js";
import { assertWasiLibcBuildInputs, wasiLibcBuildInputs } from "./package-inputs.js";
import { CommandCleanupError, confirmsRetirement, startOwned } from "../scripts/owned-command.ts";

const packageRoot = resolve(import.meta.dir, "..");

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

async function runCommand(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    signal: AbortSignal;
    timeoutMs?: number;
  },
): Promise<string> {
  const result = await startOwned([command].concat(args), {
    cwd: options.cwd,
    env: options.env,
    output: "pipe",
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 600_000,
  }).result;
  if (result.exitCode === 0 && !result.stopped) return result.stdout;
  const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
  const status = result.stopped
    ? `${result.exitCode}, interrupted or timed out`
    : String(result.exitCode);
  throw new Error(`${command} ${args.join(" ")} failed (${status})${detail ? `:\n${detail}` : ""}`);
}

async function runPhaseTask(
  task: (signal: AbortSignal) => Promise<void>,
  controller: AbortController,
  recordError: (error: unknown) => void,
): Promise<void> {
  try {
    await task(controller.signal);
  } catch (error) {
    recordError(error);
    controller.abort(error);
    throw error;
  }
}

async function executeTarballPhase(
  phase: readonly ((signal: AbortSignal) => Promise<void>)[],
  controller: AbortController,
): Promise<{ readonly cleanupFailed: boolean }> {
  controller.signal.throwIfAborted();
  let firstError: unknown;
  let hasError = false;
  const recordError = (error: unknown) => {
    if (hasError) return;
    hasError = true;
    firstError = error;
  };
  const settled = await Promise.allSettled(
    phase.map((task) => runPhaseTask(task, controller, recordError)),
  );
  const cleanupFailed = settled.some(
    (result) => result.status === "rejected" && result.reason instanceof CommandCleanupError,
  );
  if (hasError) {
    throw Object.assign(new Error("phase failed"), { cause: firstError, cleanupFailed });
  }
  controller.signal.throwIfAborted();
  return { cleanupFailed };
}

async function finishTarballScratch(
  scratch: string,
  safeToRemove: boolean,
  options: {
    removeScratch?: (path: string) => Promise<void>;
    onRetained?: (path: string) => void;
  },
): Promise<void> {
  if (safeToRemove) {
    const remove = options.removeScratch ?? ((path) => rm(path, { recursive: true, force: true }));
    await remove(scratch);
    return;
  }
  const report =
    options.onRetained ??
    ((path) => console.error(`Cleanup did not finish; retained scratch: ${path}`));
  report(scratch);
}

export async function runTarballPhases(
  scratch: string,
  phases: readonly (readonly ((signal: AbortSignal) => Promise<void>)[])[],
  options: {
    signal?: AbortSignal;
    retirementConfirmed?: () => boolean;
    removeScratch?: (path: string) => Promise<void>;
    onRetained?: (path: string) => void;
  } = {},
): Promise<{ removed: boolean }> {
  const controller = new AbortController();
  const external = options.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external?.aborted) controller.abort(external.reason);
  else external?.addEventListener("abort", onExternalAbort, { once: true });
  let safeToRemove = (options.retirementConfirmed ?? confirmsRetirement)();
  let phaseError: unknown;
  let hasPhaseError = false;
  try {
    for (const phase of phases) {
      const outcome = await executeTarballPhase(phase, controller);
      if (outcome.cleanupFailed) safeToRemove = false;
    }
    controller.signal.throwIfAborted();
  } catch (error) {
    hasPhaseError = true;
    if (error instanceof Error && "cleanupFailed" in error) {
      if ((error as { cleanupFailed?: boolean }).cleanupFailed) safeToRemove = false;
      phaseError = error.cause;
    } else {
      phaseError = error;
    }
  }
  try {
    await finishTarballScratch(scratch, safeToRemove, options);
  } finally {
    external?.removeEventListener("abort", onExternalAbort);
  }
  if (hasPhaseError) throw phaseError;
  controller.signal.throwIfAborted();
  return { removed: safeToRemove };
}

async function packRuntime(archiveDirectory: string, signal: AbortSignal): Promise<string> {
  await mkdir(archiveDirectory);
  await runCommand("bun", ["pm", "pack", "--destination", archiveDirectory], {
    cwd: packageRoot,
    signal,
  });
  const archives = (await readdir(archiveDirectory)).filter((entry) => entry.endsWith(".tgz"));
  if (archives.length !== 1)
    throw new Error(`expected one package archive, found ${archives.length}`);
  return join(archiveDirectory, archives[0]!);
}

async function prepareArchive(
  archiveDirectory: string,
  extractDirectory: string,
  consumerDirectory: string,
  retained: string | undefined,
  signal: AbortSignal,
): Promise<{ archive: string; packedRoot: string; nodeSpecifiers: string[] }> {
  await Promise.all([mkdir(extractDirectory), mkdir(consumerDirectory)]);
  const archive = retained ? resolve(retained) : await packRuntime(archiveDirectory, signal);
  await runCommand("tar", ["-xzf", archive, "-C", extractDirectory], { signal });
  const packedRoot = join(extractDirectory, "package");
  // Test files, the tests/ directory and GPU code-generation inputs are never loaded by a consumer.
  const listing = (await runCommand("tar", ["-tzf", archive], { signal })).split("\n");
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
  for (const input of wasiLibcBuildInputs) {
    const sourceInput = await readFile(join(packageRoot, input));
    const packedInput = await readFile(join(packedRoot, input));
    if (!sourceInput.equals(packedInput)) throw new Error(`archive changed ${input} bytes`);
  }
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
    // A Worker entry runs in a Worker thread (adapter/node-workers.ts); importing it is no check.
    if (typeof entry.node === "string" && !key.startsWith("./workers/"))
      nodeSpecifiers.push(key === "." ? "@waffle-os/runtime" : `@waffle-os/runtime${key.slice(1)}`);
  }
  return { archive, packedRoot, nodeSpecifiers };
}

async function packedConsumerSuite(
  scratch: string,
  archive: string,
  consumerDirectory: string,
  nodeSpecifiers: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  await writeFile(
    join(consumerDirectory, "package.json"),
    JSON.stringify({
      name: "waffle-tarball-consumer",
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}`, vite: "8.3.4" },
    }) + "\n",
  );
  await runCommand(
    "bun",
    ["install", "--no-progress", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"],
    { cwd: consumerDirectory, signal },
  );
  assertWasiLibcBuildInputs(join(consumerDirectory, "node_modules/@waffle-os/runtime"));
  await pageRunnerConsumer(consumerDirectory, signal);
  await frameworkConsumer(consumerDirectory, "packed", signal);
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
  await runCommand("node", ["--input-type=module", "--eval", nodeScript], {
    cwd: consumerDirectory,
    signal,
  });
  await runCommand(
    "bun",
    [
      "-e",
      'await import("@waffle-os/runtime"); await import("@waffle-os/runtime/adapter/worker");',
    ],
    { cwd: consumerDirectory, signal },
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
  await runCommand("bun", ["run", "vite", "build", "--outDir", join(scratch, "vite-dist")], {
    cwd: consumerDirectory,
    signal,
  });
}

function consumerCommand(
  directory: string,
  command: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  return runCommand(command, args, {
    cwd: directory,
    signal,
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
  inventory: () => [{ id: "consumer", label: "default", request: run => ({ databaseName: \`waffle-diskfs-consumer-\${run}\` }) }],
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
async function isolatedPlaywrightConsumer(
  scratch: string,
  archive: string,
  signal: AbortSignal,
): Promise<void> {
  const directory = join(scratch, "isolated-consumer");
  await mkdir(directory);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "waffle-isolated-consumer",
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}`, playwright: "1.65.2" },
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
  await consumerCommand(
    directory,
    "bun",
    ["install", "--no-progress", "--ignore-scripts", "--linker=isolated"],
    signal,
  );
  await consumerCommand(
    directory,
    "bun",
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"],
    signal,
  );
  await consumerCommand(directory, "bun", ["driver.ts"], signal);
}
async function pageRunnerConsumer(directory: string, signal: AbortSignal): Promise<void> {
  await writeFile(
    join(directory, "page.ts"),
    'export { isHostedPage, startPage, cleanupStorage } from "@waffle-os/runtime/testing/page-runner/page";',
  );
  await writeFile(join(directory, "page-runner.ts"), pageRunnerScript);
  await consumerCommand(directory, "bun", ["page-runner.ts"], signal);
  await consumerCommand(
    directory,
    "node",
    [
      "--input-type=module",
      "--eval",
      `
    for (const path of ["@waffle-os/runtime/testing/page-runner", "@waffle-os/runtime/testing/page-runner/page", "@waffle-os/runtime/testing/page-runner/playwright"]) {
      try { await import(path); throw new Error("Node accepted Bun-only entry " + path); }
      catch (error) { if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; }
    }
  `,
    ],
    signal,
  );
  const manifestPath = join(directory, "package.json");
  const manifest = record(JSON.parse(await readFile(manifestPath, "utf8")));
  manifest.devDependencies = { playwright: "1.65.2", typescript: "7.0.2", "@types/bun": "1.4.4" };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await consumerCommand(
    directory,
    "bun",
    ["install", "--no-progress", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"],
    signal,
  );
  await consumerCommand(
    directory,
    "bun",
    [
      "-e",
      `
    import { PlaywrightDriver } from "@waffle-os/runtime/testing/page-runner/playwright";
    const path = Bun.fileURLToPath(import.meta.resolve("playwright"));
    if (!path.startsWith(process.cwd() + "/node_modules/")) throw new Error("Playwright ancestor leak " + path);
    if (typeof PlaywrightDriver !== "function") throw new Error("missing explicit driver");
  `,
    ],
    signal,
  );
  // The tarball has no tests/ directory, so every exported helper must load on its own.
  const installedManifest = record(
    JSON.parse(
      await readFile(join(directory, "node_modules/@waffle-os/runtime/package.json"), "utf8"),
    ),
  );
  const helperSpecifiers = Object.keys(record(installedManifest.exports))
    .filter((key) => key.startsWith("./testing/"))
    .map((key) => `@waffle-os/runtime${key.slice(1)}`);
  await consumerCommand(
    directory,
    "bun",
    [
      "--eval",
      `
    Bun.env.PLAYWRIGHT_BROWSERS_PATH = ${JSON.stringify(join(directory, "no-browser-binaries"))};
    for (const specifier of ${JSON.stringify(helperSpecifiers)}) await import(specifier);
    `,
    ],
    signal,
  );
  await writeFile(
    join(directory, "cleanup-errors.ts"),
    await readFile(join(import.meta.dir, "fixtures/page-runner-error-consumer.ts")),
  );
  await consumerCommand(directory, "bun", ["cleanup-errors.ts"], signal);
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
  await consumerCommand(
    directory,
    "bun",
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"],
    signal,
  );
}

async function frameworkConsumer(
  directory: string,
  phase: string,
  signal: AbortSignal,
): Promise<void> {
  await consumerCommand(
    directory,
    "node",
    [
      "--input-type=module",
      "--eval",
      `
    import { createFrameworkHost } from "@waffle-os/runtime/testing/page-runner/framework";
    import { getFrameworkObservation } from "@waffle-os/runtime/testing/page-runner/framework-page";
    if (typeof createFrameworkHost !== "function" || getFrameworkObservation() !== undefined) throw new Error("bad Node framework entry");
    const entry = import.meta.resolve("@waffle-os/runtime/testing/page-runner/framework");
    if (!entry.endsWith("/node_modules/@waffle-os/runtime/dist/testing/page-runner/framework.js")) throw new Error("Node did not resolve prepared installed JavaScript");
  `,
    ],
    signal,
  );
  // instrumentDocument walks up from the installed host file to the prepared bootstrap script.
  await writeFile(join(directory, "bootstrap-lookup.mjs"), bootstrapLookupScript);
  for (const runtime of ["node", "bun"])
    await consumerCommand(directory, runtime, ["bootstrap-lookup.mjs"], signal);
  await writeFile(
    join(directory, "framework-page.ts"),
    'export { getFrameworkObservation } from "@waffle-os/runtime/testing/page-runner/framework-page";',
  );
  await consumerCommand(
    directory,
    "bun",
    [
      "--eval",
      `
    const build = await Bun.build({ entrypoints: ["./framework-page.ts"], target: "browser", metafile: true });
    if (!build.success || !build.metafile) throw new Error("framework browser graph failed");
    for (const path of Object.keys(build.metafile.inputs)) {
      if (/node:|playwright|safari-driver|framework-host|\\/(core|fs|proc|browser|network)\\//.test(path)) throw new Error("framework browser graph leak " + path);
      if (!require("node:path").resolve(path).startsWith(process.cwd() + "/")) throw new Error("framework checkout dependency leak");
    }
  `,
    ],
    signal,
  );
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
  await consumerCommand(
    directory,
    "bun",
    ["install", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"],
    signal,
  );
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
  await consumerCommand(
    directory,
    "bun",
    ["node_modules/typescript/bin/tsc", "-p", "framework-tsconfig.json"],
    signal,
  );
  for (const mode of ["unowned", "expired", "revoked", "malformed", "wrong-capabilities"]) {
    await runCommand("node", ["--experimental-strip-types", "framework-installed.ts"], {
      cwd: directory,
      signal,
      timeoutMs: 55_000,
      env: { ...process.env, NODE_PATH: "", W3_MODE: mode },
    });
    console.log(`waffle installed framework ${phase} ${mode}: checked finite abort`);
  }
}
async function sourceInstallParity(
  scratch: string,
  packedRoot: string,
  signal: AbortSignal,
): Promise<void> {
  const source = join(scratch, "source-package"),
    consumer = join(scratch, "source-consumer");
  await cp(packedRoot, source, {
    recursive: true,
    filter: (path) => path !== join(packedRoot, "dist"),
  });
  await consumerCommand(source, "bun", ["prepare.ts"], signal);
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
  await consumerCommand(
    consumer,
    "bun",
    ["install", "--production", "--no-progress", "--linker=hoisted", "--backend=copyfile"],
    signal,
  );
  const installed = join(consumer, "node_modules/@waffle-os/runtime");
  if (!existsSync(join(installed, "dist/index.js")))
    throw new Error("source preparation did not emit Node entries");
  if (!existsSync(join(installed, "dist/testing/page-runner/framework.js")))
    throw new Error("source preparation did not emit the framework host");
  const prepared = join(scratch, "source-prepared-node");
  await rename(join(installed, "dist"), prepared);
  // Remove prepared output to prove all three testing entries use their source targets.
  await pageRunnerConsumer(consumer, signal);
  // Installing explicit tooling can recopy prepared source files. W1 already ran without them.
  await rm(join(installed, "dist"), { recursive: true, force: true });
  await rename(prepared, join(installed, "dist"));
  await frameworkConsumer(consumer, "source", signal);
}

async function networkInstallParity(
  scratch: string,
  packedRoot: string,
  signal: AbortSignal,
): Promise<void> {
  const noTools = join(scratch, "empty-tools");
  const prepared = join(scratch, "prepared-offline");
  await cp(packedRoot, prepared, { recursive: true });
  await runCommand(process.execPath, ["prepare.ts"], {
    cwd: prepared,
    signal,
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

async function main(): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-tarball-"));
  const archiveDirectory = join(scratch, "archive");
  const extractDirectory = join(scratch, "extract");
  const consumerDirectory = join(scratch, "consumer");
  const controller = new AbortController();
  let interruptedSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    interruptedSignal ??= signal;
    controller.abort(new Error(`interrupted by ${signal}`));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    let prepared: { archive: string; packedRoot: string; nodeSpecifiers: string[] } | undefined;
    await runTarballPhases(
      scratch,
      [
        [
          async (signal) => {
            prepared = await prepareArchive(
              archiveDirectory,
              extractDirectory,
              consumerDirectory,
              process.argv[2],
              signal,
            );
          },
        ],
        [
          (signal) => isolatedPlaywrightConsumer(scratch, prepared!.archive, signal),
          (signal) => networkInstallParity(scratch, prepared!.packedRoot, signal),
          (signal) => sourceInstallParity(scratch, prepared!.packedRoot, signal),
          (signal) =>
            packedConsumerSuite(
              scratch,
              prepared!.archive,
              consumerDirectory,
              prepared!.nodeSpecifiers,
              signal,
            ),
        ],
      ],
      { signal: controller.signal },
    );
    console.log("waffle tarball smoke: pass");
  } catch (error) {
    if (interruptedSignal) {
      process.exitCode = 128 + (interruptedSignal === "SIGINT" ? 2 : 15);
      return;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (import.meta.main) {
  await main();
}
