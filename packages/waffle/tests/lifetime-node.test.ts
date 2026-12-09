import { expect, test } from "bun:test";
import { runNodeControl } from "./helpers/node-control.js";

// Node's `query()` lists only the calling thread's locks, so the page cannot see a live Worker's
// anchor requests there. Before the thread-ended report gated the proof, the first re-check
// reported this running Worker exited.
test("a running Worker is never reported exited under Node", async () => {
  expect(await runNodeControl("lifetime-live-node-control", "lifetime-node-worker")).toEqual({
    whileRunning: "pending",
    running: true,
    afterStop: "exited",
  });
}, 60_000);

// A group member's stop passes what `terminate()` returned to its lease, so its pages return as
// soon as the thread ended. Without that report Node's thread-scoped `query()` can never prove the
// exit, and the pages would stay withheld.
for (const stopPath of ["lease", "native-stop"]) {
  test(`a stopped group member's memory is reused under Node (${stopPath})`, async () => {
    expect(
      await runNodeControl("group-member-node-control", "lifetime-node-worker", [stopPath]),
    ).toEqual({
      quarantinedAtStop: 2,
      exiting: 0,
      quarantinedBytes: 0,
      returnedPages: 2,
      grewPage: true,
    });
  }, 60_000);
}
