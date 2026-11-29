import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Plugin, PreviewServer, ResolvedConfig, ViteDevServer } from "vite";

export interface WaffleViteOptions {
  readonly isolationHeaders?: boolean;
  readonly singleFileWorkers?: boolean;
  readonly excludeOptimizeDeps?: readonly string[];
}

const packages = [
  "@waffle-os/runtime",
  "@waffle-os/relay",
  "@waffle-os/base",
  "bash-web",
  "bun-wasm",
];

function familyDependencies(root: string): string[] {
  let directory = resolve(root);
  for (;;) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .flatMap((field) => dependencyNames(manifest, field))
        .filter((name) => name.startsWith("@waffle-os/"));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = dirname(directory);
      if (parent === directory) return [];
      directory = parent;
    }
  }
}

function dependencyNames(manifest: unknown, field: string): string[] {
  if (!manifest || typeof manifest !== "object") return [];
  const dependencies: unknown = Reflect.get(manifest, field);
  return dependencies && typeof dependencies === "object" ? Object.keys(dependencies) : [];
}

function singleFileWorkers({ worker }: ResolvedConfig): void {
  // Vite 8 resolves Rolldown options and exposes Rollup options as a deprecated alias.
  const rolldown = Object.hasOwn(worker, "rolldownOptions");
  const bundler = rolldown ? worker.rolldownOptions : worker.rollupOptions;
  const singleFile = rolldown ? { codeSplitting: false as const } : { inlineDynamicImports: true };
  const output = bundler.output;
  bundler.output = Array.isArray(output)
    ? output.map((options) => ({ ...options, ...singleFile }))
    : { ...output, ...singleFile };
}

function addIsolationHeaders({ middlewares }: ViteDevServer | PreviewServer): void {
  middlewares.use((_request, response, next) => {
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    next();
  });
}

export function waffle(options: WaffleViteOptions = {}): Plugin {
  return {
    name: "waffle",
    config(config) {
      const exclude = packages.concat(
        familyDependencies(config.root ?? "."),
        options.excludeOptimizeDeps ?? [],
      );
      return {
        optimizeDeps: { exclude: Array.from(new Set(exclude)) },
        ...(options.singleFileWorkers === false ? {} : { worker: { format: "es" } }),
      };
    },
    configResolved(config) {
      if (options.singleFileWorkers !== false) singleFileWorkers(config);
    },
    configureServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
    configurePreviewServer: options.isolationHeaders === false ? undefined : addIsolationHeaders,
  };
}
