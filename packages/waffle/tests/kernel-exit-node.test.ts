import { expect, test } from "bun:test";
import { runNodeControl } from "./helpers/node-control.js";

const runKernelControl = (control: string) => runNodeControl(control, "kernel-node-worker");

// A caller's deadline on the kernel's exit proof must not keep a host process alive: once the
// owned kernel Worker exits and only its proof is left, Node reaches `beforeExit` while the
// caller still waits.
test("a pending kernel exit proof does not keep Node alive", async () => {
  expect(await runKernelControl("kernel-exit-node-control")).toEqual({
    outcome: "pending",
  });
}, 60_000);

// The stopped kernel's exit lock never reaches the page under Node, and the re-check does not
// keep Node alive, so the thread's reported end must prompt the proof.
test("disposal settles in Node once the kernel thread ended", async () => {
  expect(await runKernelControl("kernel-dispose-node-control")).toEqual({
    outcome: "resolved",
    status: "disposed",
  });
}, 60_000);
