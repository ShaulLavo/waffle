// Advisory Knip configuration for production-only unused files, exports and types.
// Derives its entry points dynamically from package.json runtime exports and Worker/SharedWorker
// entries discovered through graph.ts, excluding tests, tooling and scripts.
// Discovery report only; never a blocking quality gate or sole authorization to delete code.
import type { KnipConfig } from "knip";
import { dirname, join } from "node:path";
import { packageRoots, reachableGraph } from "./graph.ts";
import { isProduction, packageRoot, productionGlobs } from "./map.ts";

export function buildProductionKnipConfig(manifestPath = join(packageRoot, "package.json")) {
  const root = dirname(manifestPath);
  const exportRoots = packageRoots(manifestPath).filter(isProduction);
  const { workers } = reachableGraph(exportRoots, root);
  const entries = Array.from(new Set(exportRoots.concat(workers)))
    .sort()
    .map((path) => `${path}!`);
  const project = productionGlobs
    .map((glob) => `${glob}!`)
    .concat(["!**/*.test.ts!", "!tests/**", "!tooling/**", "!scripts/**"]);
  return {
    includeEntryExports: false,
    bun: false,
    typescript: false,
    vite: false,
    playwright: false,
    vitest: false,
    "github-actions": false,
    ignore: ["tests/**", "tooling/**", "scripts/**", "**/*.test.ts"],
    tags: ["-@browserEntry", "-@compileFixture", "-@public"],
    entry: entries,
    project,
  } satisfies KnipConfig;
}

export default buildProductionKnipConfig();
