import { readFileSync } from "node:fs";
import { ExecutionUnwind } from "../../core/unwind.js";
import type { FilesystemClient } from "../../fs/client.js";
import type { FilesystemRequestAllocator } from "../../fs/request-memory.js";
import { detachFilesystemWatch, FilesystemWatch } from "../../fs/client/watch.js";

export function clientAllocator(client: FilesystemClient): FilesystemRequestAllocator {
  return Reflect.get(Reflect.get(client, "requests"), "allocator") as FilesystemRequestAllocator;
}

function evaluate(
  file: string,
  exports: string,
  bindings: Record<string, unknown>,
): Record<string, unknown> {
  const source = readFileSync(new URL(file, import.meta.url), "utf8")
    .replace(/^import\b[^;]*;\n/gm, "")
    .replace(/^export \{[^}]*\};\n/gm, "")
    .replace(/^export /gm, "");
  const output = new Bun.Transpiler({ loader: "ts" }).transformSync(
    source.concat(`\nreturn { ${exports} };\n`),
  );
  return new Function(...Object.keys(bindings).concat(output))(...Object.values(bindings));
}

/** Evaluate the production owners with local capture hooks instead of replacing module globals. */
export function isolatedFilesystemClient(
  bindings: Record<string, unknown>,
): typeof FilesystemClient {
  const request = evaluate(
    "../../fs/client/requests.ts",
    "FilesystemCompletion, FilesystemRequests, observeResolveWait",
    bindings,
  );
  const io = evaluate("../../fs/client/file-io.ts", "FilesystemFileIO", bindings);
  const locks = evaluate("../../fs/client/locks.ts", "FilesystemLocks", {
    ...bindings,
    ExecutionUnwind,
  });
  return evaluate("../../fs/client.ts", "FilesystemClient", {
    ...bindings,
    ...request,
    ...io,
    ...locks,
    FilesystemWatch,
    detachFilesystemWatch,
  }).FilesystemClient as typeof FilesystemClient;
}
