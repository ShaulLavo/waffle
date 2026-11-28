import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const wasiLibcBuildInputs = [
  "scripts/build-wasi-libc.sh",
  "patches/wasi-libc/preopen-scan.patch",
  "patches/wasi-libc/command-cwd-startup.patch",
] as const;

function inputPath(root: string, relativePath: string): string {
  return join(resolve(root), relativePath);
}

export function assertWasiLibcBuildInputs(root: string): void {
  const packageRoot = resolve(root);
  const builder = inputPath(packageRoot, wasiLibcBuildInputs[0]);
  if (!existsSync(builder)) throw new Error(`package is missing ${wasiLibcBuildInputs[0]}`);
  const builderSource = readFileSync(builder, "utf8");
  for (const relativePatch of wasiLibcBuildInputs.slice(1)) {
    const patch = inputPath(packageRoot, relativePatch);
    if (!existsSync(patch)) throw new Error(`package is missing ${relativePatch}`);
    if (!builderSource.includes(relativePatch)) {
      throw new Error(`WASI libc builder does not use ${relativePatch}`);
    }
    if (readFileSync(patch).length === 0) throw new Error(`${relativePatch} is empty`);
  }
}
