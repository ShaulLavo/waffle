import { describe, expect, test } from "bun:test";
import {
  MAX_RUNTIME_THREADS,
  ProcessThreadImages,
  type BuiltThreadImage,
  type ThreadImageSteps,
} from "../browser/process-broker/threads/images.ts";
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.ts";

const FIRST_KEY = 100;

function payload(ticket: number): ThreadLaunchPayload {
  return { ticket, mainImage: 1, pid: 7, tid: ticket + 1, startArg: 0 };
}

/** A built image the test drives: it records admit and abort, and settles start and stop on cue. */
function image(key: number, options: { readonly admitThrows?: boolean } = {}) {
  const started = Promise.withResolvers<boolean>();
  const stopped = Promise.withResolvers<void>();
  const calls: string[] = [];
  const built: BuiltThreadImage = {
    key,
    admit() {
      calls.push("admit");
      if (options.admitThrows) throw new Error("admission failed");
    },
    abort() {
      calls.push("abort");
    },
    started: started.promise,
    stopped: stopped.promise,
  };
  return { built, calls, started, stopped };
}

function component(build: ThreadImageSteps["build"]) {
  const replies = { ready: [] as number[], failed: [] as number[], reported: [] as unknown[] };
  const threads = new ProcessThreadImages(
    { build },
    {
      threadReady: (key) => replies.ready.push(key),
      threadFailed: (ticket) => replies.failed.push(ticket),
      report: (error) => replies.reported.push(error),
    },
  );
  return { threads, replies };
}

/** Let every queued continuation run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("page thread images", () => {
  test("a started image answers ready; one that stops first answers nothing", async () => {
    const images = [image(FIRST_KEY), image(FIRST_KEY + 1)];
    const { threads, replies } = component(async (launch) => images[launch.ticket]!.built);
    threads.launch(payload(0));
    threads.launch(payload(1));
    await settle();
    expect(images.map((entry) => entry.calls)).toEqual([["admit"], ["admit"]]);

    images[0]!.started.resolve(true);
    images[1]!.started.resolve(false);
    await settle();
    expect(replies.ready).toEqual([FIRST_KEY]);
    expect(replies.failed).toEqual([]);
  });

  test("a build that throws reports the ticket failed and frees its place", async () => {
    const { threads, replies } = component(async () => {
      throw new Error("no park lane");
    });
    threads.launch(payload(5));
    await settle();
    expect(replies.failed).toEqual([5]);
    expect(replies.reported).toHaveLength(1);
    expect(threads.running).toBe(0);
  });

  test("an image that cannot be admitted is reported failed and aborted", async () => {
    const refused = image(FIRST_KEY, { admitThrows: true });
    const { threads, replies } = component(async () => refused.built);
    threads.launch(payload(3));
    await settle();
    expect(replies.failed).toEqual([3]);
    expect(refused.calls).toEqual(["admit", "abort"]);
    expect(threads.running).toBe(0);
  });

  test("the runtime cap refuses a launch until a running image stops", async () => {
    const images = new Map<number, ReturnType<typeof image>>();
    const { threads, replies } = component(async (launch) => {
      const entry = image(FIRST_KEY + launch.ticket);
      images.set(launch.ticket, entry);
      return entry.built;
    });
    for (let ticket = 0; ticket < MAX_RUNTIME_THREADS; ticket++) threads.launch(payload(ticket));
    threads.launch(payload(MAX_RUNTIME_THREADS));
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS]);

    await settle();
    images.get(0)!.stopped.resolve();
    await settle();
    expect(threads.running).toBe(MAX_RUNTIME_THREADS - 1);
    const next = MAX_RUNTIME_THREADS + 1;
    threads.launch(payload(next));
    await settle();
    expect(replies.failed).toEqual([MAX_RUNTIME_THREADS]);
    expect(images.get(next)!.calls).toEqual(["admit"]);
  });
});
