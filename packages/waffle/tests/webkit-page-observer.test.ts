import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Page } from "playwright";
import { observeWebKitPage } from "../testing/webkit-diagnostics.ts";

const original = console.error;

function fakePage(): Page {
  const fake = {
    once: () => fake,
    url: () => "http://127.0.0.1:1/?token",
    isClosed: () => false,
    context: () => ({ browser: () => ({ isConnected: () => true }) }),
  };
  return fake as unknown as Page;
}

describe("WebKit page observer", () => {
  let errors: ReturnType<typeof spyOn<Console, "error">>;
  beforeEach(() => {
    errors = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());
  const reports = (): Record<string, unknown>[] =>
    errors.mock.calls.map(([line]) => JSON.parse(String(line)));

  test("a failure caused by shutdown still names the phase the page was in", () => {
    const diagnostics = observeWebKitPage(fakePage(), "link");
    diagnostics.enter("evaluation");
    diagnostics.shutdown("signal shutdown");
    diagnostics.enter("late phase");
    diagnostics.fail();
    expect(reports()).toEqual([
      {
        webkitPage: "link",
        event: "failure",
        phase: "evaluation",
        shutdown: "signal shutdown",
        url: "http://127.0.0.1:1/",
        closed: false,
        browserConnected: true,
      },
    ]);
  });

  test("a failure before shutdown reports no shutdown reason", () => {
    const diagnostics = observeWebKitPage(fakePage(), "link");
    diagnostics.enter("navigation");
    diagnostics.fail();
    expect(reports()[0]).toMatchObject({ phase: "navigation" });
    expect(reports()[0]).not.toHaveProperty("shutdown");
  });
});

test("later tests in the process get the real console.error back", () => {
  expect(console.error).toBe(original);
});
