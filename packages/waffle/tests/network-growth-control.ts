import assert from "node:assert/strict";
import { networkGrowth, traceNetworkGrowth } from "../tooling/network-growth.js";
import { instantiate, type BufferExports } from "../browser/net/network.buffer.js";

/**
 * The translated module grows by copying into a fresh `ArrayBuffer`, so 136 growths leave about
 * 37 GB of dropped buffers for the collector. Bun frees them late enough to peak near 4 GiB, which
 * a memory-capped runner kills. Collecting after each growth bounds the peak without changing the
 * traced allocator or any assertion.
 */
function collectAfterGrowth(exports: BufferExports): Record<string, unknown> {
  const write = exports.net_write;
  if (typeof write !== "function") throw new Error("Missing network export net_write");
  let buffer = exports.memory.buffer;
  const collectingWrite = (id: number, length: number): unknown => {
    const count: unknown = write(id, length);
    if (exports.memory.buffer === buffer) return count;
    buffer = exports.memory.buffer;
    Bun.gc(true);
    return count;
  };
  return Object.assign(Object.create(null), exports, { net_write: collectingWrite });
}

const form = process.argv[2];
const trace =
  form === "wasm"
    ? await networkGrowth(
        new Uint8Array(
          await Bun.file(new URL("../browser/net/network.wasm", import.meta.url)).arrayBuffer(),
        ),
      )
    : (() => {
        const exports = instantiate({ waffle_tcp_host: { io: () => -10 } });
        return traceNetworkGrowth(collectAfterGrowth(exports), exports.memory);
      })();
assert.equal(trace.growthPages.length, 136);
console.log(JSON.stringify({ form, ...trace }));
