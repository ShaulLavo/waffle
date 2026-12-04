import { gzipSync } from "node:zlib";
import { resolve } from "node:path";

async function measure(entry: string): Promise<number> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!result.success || !result.outputs[0])
    throw new AggregateError(result.logs, `GPU bundle failed: ${entry}`);
  return gzipSync(Buffer.from(await result.outputs[0].arrayBuffer()), { level: 9 }).byteLength;
}

export async function gpuSize(root = resolve(import.meta.dir, "..")) {
  const [display, guest, service] = await Promise.all([
    measure(resolve(root, "browser/display/owner.ts")),
    measure(resolve(root, "browser/gpu/guest.ts")),
    measure(resolve(root, "browser/gpu/service-worker.ts")),
  ]);
  return { display, guest, service };
}

if (import.meta.main) console.log(JSON.stringify(await gpuSize()));
