import { expect, test } from "bun:test";
import { FixtureOwner, type FixtureHost } from "../../testing/page-runner/fixture-owner.js";

test("fixture is inert until start and joins actual callback before one close", async () => {
  const events: string[] = [];
  const entered = Promise.withResolvers<void>();
  const latch = Promise.withResolvers<unknown>();
  const owner = new FixtureOwner({
    caseId: "c",
    create: () => ({
      async start({ origin }) {
        events.push(origin);
        return [
          {
            path: "/idle",
            get: () => {
              entered.resolve();
              return latch.promise;
            },
          },
        ];
      },
      async close() {
        events.push("close");
      },
    }),
  });
  expect(events).toEqual([]);
  await owner.start({
    origin: "http://127.0.0.1:1234",
    run: "r",
    scratch: "unused",
    signal: new AbortController().signal,
  });
  const pending = owner.get("/idle", {
    signal: new AbortController().signal,
    deadline: performance.now() + 1000,
  });
  await entered.promise;
  owner.revoke("stop");
  const result = await owner.finish(performance.now() + 20);
  expect(result.callbacks.status).toBe("unconfirmed");
  expect(result.fixture.status).toBe("unconfirmed");
  expect(events).toEqual(["http://127.0.0.1:1234"]);
  latch.resolve({ sockets: 0 });
  await expect(pending).rejects.toThrow();
  await owner.closed;
  expect(events).toEqual(["http://127.0.0.1:1234", "close"]);
  expect(result.fixture.status).toBe("unconfirmed");
});

test("startup loss retains actual startup and closes once only after it settles", async () => {
  const startup = Promise.withResolvers<[]>();
  const entered = Promise.withResolvers<void>();
  let closes = 0;
  const owner = new FixtureOwner({
    caseId: "start",
    create: () => ({
      start: () => {
        entered.resolve();
        return startup.promise;
      },
      close: async () => {
        closes++;
      },
    }),
  });
  const starting = owner.start({
    origin: "http://localhost",
    run: "r",
    scratch: "owned",
    signal: new AbortController().signal,
  });
  void starting.catch(() => {});
  await entered.promise;
  const cleanup = await owner.finish(performance.now() + 15);
  expect(cleanup.callbacks.status).toBe("unconfirmed");
  expect(cleanup.callbacks.detail).toContain("startup settled=false");
  expect(closes).toBe(0);
  startup.resolve([]);
  await expect(starting).rejects.toThrow();
  await owner.closed;
  expect(closes).toBe(1);
  expect(cleanup.fixture.status).toBe("unconfirmed");
});
test("startup join and close share a single decreasing cleanup budget", async () => {
  const close = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  // A controlled clock: this owner's deadlines are recorded with when they would end, and expire
  // only when the test moves the clock past them.
  let now = 1_000;
  const deadlines: { ends: number; expire: () => void }[] = [];
  const host: FixtureHost = {
    now: () => now,
    timeout: (ms) => {
      const controller = new AbortController();
      deadlines.push({ ends: now + ms, expire: () => controller.abort() });
      return controller.signal;
    },
  };
  const owner = new FixtureOwner(
    {
      caseId: "budget",
      create: () => ({
        start: async () => {
          await started.promise;
          return [];
        },
        close: () => close.promise,
      }),
    },
    undefined,
    host,
  );
  const starting = owner.start({
    origin: "http://localhost",
    run: "r",
    scratch: "owned",
    signal: new AbortController().signal,
  });
  await Promise.resolve();
  const deadline = now + 30;
  const finishing = owner.finish(deadline);
  now += 15;
  started.resolve();
  await starting.catch(() => {});
  await Bun.sleep(0);
  // Startup joined and the close began, still within one budget that ends at the deadline.
  expect(deadlines.map(({ ends }) => ends)).toEqual([deadline]);
  now = deadline;
  for (const due of deadlines) due.expire();
  const cleanup = await finishing;
  expect(cleanup.fixture.status).toBe("unconfirmed");
  close.resolve();
  await owner.closed;
});
for (const error of [null, undefined, false, ""]) {
  test(`falsy close rejection remains a failed actual close: ${String(error)}`, async () => {
    const owner = new FixtureOwner({
      caseId: "close",
      create: () => ({ start: async () => [], close: () => Promise.reject(error) }),
    });
    const cleanup = await owner.finish(performance.now() + 100);
    expect(cleanup.fixture.status).toBe("unconfirmed");
  });
}

test("deadline abort does not settle a callback that ignores it or erase its join debt", async () => {
  const aborted = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let closes = 0;
  const owner = new FixtureOwner({
    caseId: "deadline",
    create: () => ({
      start: async () => [
        {
          path: "/held",
          get: async ({ signal }) => {
            signal.addEventListener("abort", () => aborted.resolve(), { once: true });
            await release.promise;
            return { serialized: true };
          },
        },
      ],
      close: async () => {
        closes++;
      },
    }),
  });
  await owner.start({
    origin: "http://localhost",
    run: "r",
    scratch: "unused",
    signal: new AbortController().signal,
  });
  const pending = owner.get("/held", {
    signal: new AbortController().signal,
    deadline: performance.now() + 30,
  });
  void pending.catch(() => {});
  try {
    await aborted.promise;
    const result = await owner.finish(performance.now() + 1);
    expect(result.callbacks.status).toBe("unconfirmed");
    expect(result.fixture.status).toBe("unconfirmed");
    expect(closes).toBe(0);
    release.resolve();
    await expect(pending).rejects.toThrow();
    await owner.closed;
    expect(closes).toBe(1);
    expect(result.callbacks.status).toBe("unconfirmed");
  } finally {
    release.resolve();
    await pending.catch(() => {});
    await owner.closed;
  }
});
