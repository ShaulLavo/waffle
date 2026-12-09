import assert from "node:assert/strict";
import { networkGrowth, traceNetworkGrowth } from "../tooling/network-growth.js";
import { type BufferExports, instantiate } from "../browser/net/network.buffer.js";

/**
 * The translated module grows by copying its whole memory into a new ArrayBuffer. The trace runs
 * synchronously, so the replaced copies pile up faster than Bun reclaims them, and the control's
 * total peak RSS reached about 3.8 GiB for a module that ends at 8,730 pages (546 MiB). Collect
 * each copy as soon as the module replaces it, so the control holds only the memory the trace
 * proves.
 */
function collectingReplacedBuffers(memory: BufferExports["memory"]) {
  let current = memory.buffer;
  return {
    get buffer() {
      const buffer = memory.buffer;
      if (buffer === current) return buffer;
      current = buffer;
      Bun.gc(true);
      return buffer;
    },
  };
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
        return traceNetworkGrowth(exports, collectingReplacedBuffers(exports.memory));
      })();
assert.equal(trace.growthPages.length, 136);
console.log(JSON.stringify({ form, ...trace }));
