import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function tsBlocks(docs: string): string[] {
  return Array.from(docs.matchAll(/```ts\n([\s\S]*?)\n```/g), (match) => match[1] ?? "");
}

function viteConfigFromDocs(docs: string): string {
  const block = tsBlocks(docs).find((code) => code.includes("@waffle-os/runtime/vite"));
  if (!block) throw new Error("Missing documented vite.config.ts");
  return block;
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

test("the documented Vite build starts the default runtime with its real filesystem Worker", async () => {
  const waffle = resolve(import.meta.dir, "..");
  const docs = await Bun.file(resolve(waffle, "../../docs/getting-started.md")).text();
  expect(tsBlocks(docs).some((code) => code.includes("createRuntime("))).toBe(true);
  const scratch = await mkdtemp(join(tmpdir(), "waffle-default-package-"));
  try {
    const modules = join(scratch, "node_modules");
    const vite = join(waffle, "node_modules/vite");
    await mkdir(join(modules, "@waffle-os"), { recursive: true });
    await Promise.all([
      symlink(waffle, join(modules, "@waffle-os/runtime"), "dir"),
      symlink(vite, join(modules, "vite"), "dir"),
      writeFile(join(scratch, "package.json"), '{"type":"module","private":true}'),
      writeFile(join(scratch, "index.html"), minimalHtml),
      writeFile(join(scratch, "vite.config.ts"), viteConfigFromDocs(docs)),
      writeFile(join(scratch, "app.ts"), defaultRuntimeApp),
    ]);
    execFileSync(process.execPath, [join(vite, "bin/vite.js"), "build", "--base", "./"], {
      cwd: scratch,
      timeout: 30_000,
    });
    const html = await Bun.file(join(scratch, "dist/index.html")).text();
    const entry = /<script type="module"[^>]* src="([^"]+\.js)"/.exec(html)?.[1];
    if (!entry) throw new Error("Vite did not emit the page module");
    const control = new URL("./fixtures/documented-startup-control.ts", import.meta.url).pathname;
    const output = execFileSync(
      process.execPath,
      [control, pathToFileURL(join(scratch, "dist", entry)).href],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(output).toBe("");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 60_000);
