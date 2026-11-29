import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, resolveConfig } from "vite";
import { waffle } from "../vite.js";

test("the Vite plugin keeps package workers out of optimizeDeps and sets isolation on 304", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-vite-plugin-"));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: { "@waffle-os/test-program": "1.0.0" },
      }),
    );
    await writeFile(join(root, "main.ts"), "export const ready = true;");
    server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [waffle({ excludeOptimizeDeps: ["another-worker"] })],
      optimizeDeps: { exclude: ["existing"] },
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    expect(server.config.optimizeDeps.exclude).toEqual(
      expect.arrayContaining([
        "existing",
        "@waffle-os/runtime",
        "@waffle-os/test-program",
        "another-worker",
      ]),
    );
    expect(server.config.worker.format).toBe("es");
    expect(server.config.worker.rolldownOptions.output).toMatchObject({ codeSplitting: false });
    const url = new URL("/main.ts", server.resolvedUrls!.local[0]);
    const asset = await fetch(url);
    expect(asset.status).toBe(200);
    const etag = asset.headers.get("etag");
    expect(etag).toBeTruthy();
    await asset.text();
    const cached = await fetch(url, { headers: { "If-None-Match": etag! } });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(cached.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
    expect(cached.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("single-file workers can be disabled without dropping Vite's existing worker output", async () => {
  const output = { codeSplitting: true, compact: true };
  const config = await resolveConfig(
    {
      configFile: false,
      root: import.meta.dir,
      plugins: [waffle({ singleFileWorkers: false, isolationHeaders: false })],
      worker: { rolldownOptions: { output } },
    },
    "build",
  );
  expect(config.worker.format).toBe("iife");
  expect(config.worker.rolldownOptions.output).toMatchObject(output);
});
