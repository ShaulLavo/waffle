import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// A relative import that names a `.ts` file loads that source file as it is, which is how Node's
// strip-only TypeScript runs the shared guest-realm and host modules without a build. Every module
// reached that way must name its own runtime imports by `.ts` too: Node resolves `../control.js`
// beside the source, where only `control.ts` exists, and fails with ERR_MODULE_NOT_FOUND.

const root = resolve(import.meta.dir, "../..");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Package source files, without tests, generated output or dependencies. */
function sourceFiles(): string[] {
  const glob = new Bun.Glob("**/*.ts");
  return Array.from(glob.scanSync({ cwd: root }), (path) => path).filter(
    (path) =>
      !path.endsWith(".d.ts") &&
      !path.endsWith(".test.ts") &&
      !/^(?:tests|dist|node_modules)\//.test(path) &&
      !path.includes("/node_modules/"),
  );
}

/** The relative specifiers `path` imports at runtime; type-only imports are erased. */
function runtimeImports(path: string): string[] {
  const code = readFileSync(join(root, path), "utf8");
  return transpiler
    .scanImports(code)
    .map((entry) => entry.path)
    .filter((specifier) => specifier.startsWith("."));
}

const packagePath = (from: string, specifier: string) =>
  relative(root, resolve(dirname(join(root, from)), specifier));

/**
 * Each runtime import, in a module some package source loads by its `.ts` file, that does not
 * name a `.ts` file itself, as `"<module> imports <specifier>"`.
 */
export function sourceGraphViolations(): string[] {
  const reached = new Set<string>();
  for (const file of sourceFiles()) {
    for (const specifier of runtimeImports(file)) {
      if (specifier.endsWith(".ts")) reached.add(packagePath(file, specifier));
    }
  }
  const pending = Array.from(reached);
  const violations: string[] = [];
  while (pending.length > 0) {
    const module = pending.pop()!;
    for (const specifier of runtimeImports(module)) {
      if (!specifier.endsWith(".ts")) {
        violations.push(`${module} imports ${specifier}`);
        continue;
      }
      const target = packagePath(module, specifier);
      if (reached.has(target)) continue;
      reached.add(target);
      pending.push(target);
    }
  }
  return violations.sort();
}
