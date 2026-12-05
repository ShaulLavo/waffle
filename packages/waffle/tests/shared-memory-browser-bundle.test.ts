import { expect, test, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wasiGrep } from "./fixtures/wasi-grep.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

function tsBlocks(docs: string): string[] {
  return Array.from(docs.matchAll(/```ts\n([\s\S]*?)\n```/g), (match) => match[1] ?? "");
}

function viteConfigFromDocs(docs: string): string {
  const block = tsBlocks(docs).find((code) => code.includes("@waffle-os/runtime/vite"));
  if (!block) throw new Error("Missing documented vite.config.ts");
  return block;
}

function quickstartAppFromDocs(docs: string): string {
  const block = tsBlocks(docs).find((code) => code.includes("createRuntime("));
  if (!block) throw new Error("Missing documented quickstart app.ts");
  return block;
}

function wrapStartup(source: string): string {
  if (!source.includes("try {")) throw new Error("Expected try block in documented app.ts");
  return (
    source.replace(
      "try {",
      "globalThis.documentedPlatform = runtime.sharedMemory.snapshot().platform;\nglobalThis.documentedStartup = (async () => {\ntry {",
    ) + "\n})();\n"
  );
}

const minimalHtml = '<!doctype html><script type="module" src="/app.ts"></script>\n';
const defaultRuntimeApp = `import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime();
globalThis.documentedPlatform = runtime.sharedMemory.snapshot().platform;
globalThis.documentedStartup = (async () => {
  try {
    await runtime.filesystem.writeFile("/hello.txt", "hello from Waffle");
    const bytes = await runtime.filesystem.readFile("/hello.txt");
    document.body.textContent = new TextDecoder().decode(bytes);
  } finally {
    await runtime.dispose();
  }
})();
`;

async function runViteDocumentedBuild(options: {
  viteConfig: string;
  appSource: string;
  mode: "filesystem" | "quickstart";
  baseFixture?: boolean;
}): Promise<void> {
  const waffle = resolve(import.meta.dir, "..");
  const scratch = await mkdtemp(join(tmpdir(), "waffle-default-package-"));
  try {
    const modules = join(scratch, "node_modules");
    const vite = join(waffle, "node_modules/vite");
    await mkdir(join(modules, "@waffle-os"), { recursive: true });
    const writes: Promise<unknown>[] = [
      symlink(waffle, join(modules, "@waffle-os/runtime"), "dir"),
      symlink(vite, join(modules, "vite"), "dir"),
      writeFile(join(scratch, "package.json"), '{"type":"module","private":true}'),
      writeFile(join(scratch, "index.html"), minimalHtml),
      writeFile(join(scratch, "vite.config.ts"), options.viteConfig),
      writeFile(join(scratch, "app.ts"), options.appSource),
    ];
    if (options.baseFixture) {
      const baseDir = join(modules, "@waffle-os/base");
      const grepWasm = await wasiGrep();
      await mkdir(baseDir, { recursive: true });
      writes.push(
        writeFile(
          join(baseDir, "package.json"),
          '{"name":"@waffle-os/base","type":"module","exports":{".":"./index.js"}}',
        ),
        writeFile(join(baseDir, "grep.wasm"), grepWasm),
        writeFile(
          join(baseDir, "index.js"),
          `import { defineProgramPackage } from "@waffle-os/runtime/programs";
export const base = defineProgramPackage({
  name: "base",
  programs: [{ path: "/usr/bin/grep", aliases: ["/bin/grep"], wasm: new URL("./grep.wasm", import.meta.url) }],
});
`,
        ),
      );
    }
    await Promise.all(writes);
    execFileSync(process.execPath, [join(vite, "bin/vite.js"), "build", "--base", "./"], {
      cwd: scratch,
      timeout: 30_000,
    });
    const html = await Bun.file(join(scratch, "dist/index.html")).text();
    const entry = /<script type="module"[^>]* src="([^"]+\.js)"/.exec(html)?.[1];
    if (!entry) throw new Error("Vite did not emit the page module");
    const control = fileURLToPath(
      new URL("./fixtures/documented-startup-control.ts", import.meta.url),
    );
    const output = execFileSync(
      process.execPath,
      [control, pathToFileURL(join(scratch, "dist", entry)).href, options.mode],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(output).toBe("");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("the documented Vite build starts the default runtime with its real filesystem Worker", async () => {
  const waffle = resolve(import.meta.dir, "..");
  const docs = await Bun.file(resolve(waffle, "../../docs/getting-started.md")).text();
  await runViteDocumentedBuild({
    viteConfig: viteConfigFromDocs(docs),
    appSource: defaultRuntimeApp,
    mode: "filesystem",
  });
}, 60_000);

test("the documented Vite quickstart runs its extracted app and WASI command", async () => {
  const waffle = resolve(import.meta.dir, "..");
  const docs = await Bun.file(resolve(waffle, "../../docs/getting-started.md")).text();
  await runViteDocumentedBuild({
    viteConfig: viteConfigFromDocs(docs),
    appSource: wrapStartup(quickstartAppFromDocs(docs)),
    mode: "quickstart",
    baseFixture: true,
  });
}, 60_000);
