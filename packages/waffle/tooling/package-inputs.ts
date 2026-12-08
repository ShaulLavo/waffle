import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { wasiLibcBuildInputs } from "../../../tools/program-build-tools.ts";
import { readWasiLibcPin } from "../../../tools/wasi-libc-install.ts";

export { wasiLibcBuildInputs };

function inputPath(root: string, relativePath: string): string {
  return join(resolve(root), relativePath);
}

export function assertWasiLibcBuildInputs(root: string): void {
  const packageRoot = resolve(root);
  for (const relativeInput of wasiLibcBuildInputs) {
    const file = inputPath(packageRoot, relativeInput);
    if (!existsSync(file)) throw new Error(`package is missing ${relativeInput}`);
    if (readFileSync(file).length === 0) throw new Error(`${relativeInput} is empty`);
  }
  const builderSource = readFileSync(inputPath(packageRoot, wasiLibcBuildInputs[0]), "utf8");
  if (!builderSource.includes("wasi-libc.json")) {
    throw new Error("WASI libc builder does not reference scripts/wasi-libc.json");
  }
  if (!builderSource.includes("wasi-libc-install")) {
    throw new Error("WASI libc builder does not invoke wasi-libc-install");
  }
  readWasiLibcPin(packageRoot);
}
