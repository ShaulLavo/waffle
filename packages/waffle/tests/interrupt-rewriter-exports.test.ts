import { expect, test } from "bun:test";
import * as rewriter from "@waffle-os/runtime/testing/interrupt";
import type { InterruptRewriteOptions } from "@waffle-os/runtime/testing/interrupt";

test("the test interrupt entry exposes the defensive rewriter", () => {
  expect(rewriter).not.toHaveProperty("rewriteInterruptsOwned");
  expect(Object.keys(rewriter).sort()).toEqual([
    "InterruptModuleCache",
    "compileInterruptible",
    "fatalInterrupt",
    "rewriteInterrupts",
  ]);
  const options: InterruptRewriteOptions = { interval: 1 };
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  expect(WebAssembly.validate(rewriter.rewriteInterrupts(bytes, options))).toBe(true);
});
