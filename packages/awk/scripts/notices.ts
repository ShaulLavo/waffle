import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { wasiLibcNotices } from "../../../tools/program-notices.ts";
import { packageRoot } from "./build-config.ts";
import { sourceLock } from "./source-lock.ts";

export function generateNotices(): void {
  const license = readFileSync(resolve(packageRoot, "LICENSE"), "utf8");
  const notices = [
    `# Third-party notices\n\n## The One True Awk\n\nSource revision: ${sourceLock.upstream.revision}\n\n${license}\n`,
    wasiLibcNotices(),
  ].join("\n");
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true });
  writeFileSync(resolve(packageRoot, "dist/THIRD_PARTY_NOTICES.txt"), notices);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  generateNotices();
}
