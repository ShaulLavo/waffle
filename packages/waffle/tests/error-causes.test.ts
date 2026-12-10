import { expect, spyOn, test } from "bun:test";
import { describeErrorCauses, reportWithCauses } from "../core/control/error-causes.ts";
import { ProcessError } from "../core/control/errors.ts";
import { hostileErrorField } from "./fixtures/hostile-error.ts";

test("an error without causes adds no lines", () => {
  expect(describeErrorCauses(new Error("plain"))).toBe("");
  expect(describeErrorCauses("not an error")).toBe("");
});

test("aggregate members and their causes each get an indented line", () => {
  const stop = new Error("worker refused termination");
  const retirement = new ProcessError(29, "process physical retirement failed", { cause: stop });
  const cleanup = new AggregateError([retirement, "pipe close"], "Process broker cleanup failed");
  expect(describeErrorCauses(cleanup)).toBe(
    [
      "  - ProcessError: process physical retirement failed",
      "    caused by Error: worker refused termination",
      "  - pipe close",
    ].join("\n"),
  );
});

test("a cause cycle stops after one lap", () => {
  const first = new Error("first");
  const second = new Error("second", { cause: first });
  first.cause = second;
  expect(describeErrorCauses(first)).toBe(
    ["  caused by Error: second", "    caused by Error: first"].join("\n"),
  );
});

test("a flat aggregate of 100,000 members lists a bounded number and counts the rest", () => {
  const members = Array.from({ length: 100_000 }, (_, index) => `stop ${index}`);
  const lines = describeErrorCauses(new AggregateError(members, "cleanup failed")).split("\n");
  expect(lines.length).toBe(33);
  expect(lines[31]).toBe("  - stop 31");
  expect(lines[32]).toBe("  ... at least 99968 more causes or members not shown");
});

test("a cause a million characters long is cut and says how much was left out", () => {
  const cause = "x".repeat(1_000_000);
  const text = describeErrorCauses(new Error("stop failed", { cause }));
  expect(text.length).toBeLessThan(600);
  expect(text.endsWith(`... (${1_000_000 - 512} more characters)`)).toBe(true);
});

test("a cause with no string form is described instead of throwing", () => {
  const error = new ProcessError(29, "process physical retirement failed", {
    cause: Object.create(null),
  });
  expect(describeErrorCauses(error)).toBe("  caused by [object without a string form]");
});

test("URL credentials, queries and fragments in causes are never printed", () => {
  const signed =
    "https://agent:hunter2@stop.example/v1/stop?X-Amz-Signature=tok3n-secret&id=9#frag-secret";
  const stop = new TypeError(`stop request to ${signed} failed`);
  const text = describeErrorCauses(new Error("retirement failed", { cause: stop }));
  expect(text).toBe(
    "  caused by TypeError: stop request to https://[redacted]@stop.example/v1/stop?[redacted]#[redacted] failed",
  );
  for (const secret of ["hunter2", "tok3n-secret", "frag-secret", "agent"])
    expect(text).not.toContain(secret);
});

// Chromium and WebKit render console.error(heading, error) as this same first line; Firefox renders
// it as `${heading} Error`, so there the one-string report's first line also names the error.
test("the console report is one call whose first line is the heading, then the error's name and message", () => {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const error = new ProcessError(29, "process physical retirement failed", {
      cause: new Error("worker refused termination"),
    });
    reportWithCauses("runtime: process controller failed", error);
    expect(spy.mock.calls).toEqual([
      [
        [
          "runtime: process controller failed ProcessError: process physical retirement failed",
          "  caused by Error: worker refused termination",
        ].join("\n"),
      ],
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("a report keeps its console call when a cause cannot be read", () => {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const error = new Error("controller failed");
    hostileErrorField(error, "cause", {
      get() {
        throw new Error("hostile getter");
      },
    });
    const opaque = new ProcessError(29, "retirement failed", { cause: Object.create(null) });
    reportWithCauses("runtime: process controller failed", error);
    reportWithCauses("runtime: process controller failed", opaque);
    expect(spy.mock.calls).toEqual([
      ["runtime: process controller failed", error],
      [
        "runtime: process controller failed ProcessError: retirement failed\n  caused by [object without a string form]",
      ],
    ]);
  } finally {
    spy.mockRestore();
  }
});

for (const [url, shown] of [
  [
    "https://agent:pa@ss@host.example/a?sig=s1#f1",
    "https://[redacted]@host.example/a?[redacted]#[redacted]",
  ],
  ["//agent:pass@cdn.example/x.wasm?sig=s2", "//[redacted]@cdn.example/x.wasm?[redacted]"],
  ["/v1/stop?token=s3", "/v1/stop?[redacted]"],
  ["/v1/stop#s4", "/v1/stop#[redacted]"],
  ["stop?token=s5", "stop?[redacted]"],
  ["?token=fixture-query", "?[redacted]"],
  ["?token=fixture-query#frag", "?[redacted]#[redacted]"],
  ["stop#fixture-fragment", "stop#[redacted]"],
  ["#access_token=fixture-fragment", "#[redacted]"],
  ["../stop?token=s6#f6", "../stop?[redacted]#[redacted]"],
  ["https://host.example/plain", "https://host.example/plain"],
  ["issue #3", "issue #3"],
  ["issue #3, then retry", "issue #3, then retry"],
  ["(#3)", "(#3)"],
  ["failed?", "failed?"],
] as const)
  test(`a cause naming ${url} shows ${shown}`, () => {
    const cause = new Error(`stop ${url} refused`);
    expect(describeErrorCauses(new Error("retirement failed", { cause }))).toBe(
      `  caused by Error: stop ${shown} refused`,
    );
  });

for (const [part, secret] of [
  ["https://agent:hun", "hunter2"],
  ["https://host.example/stop?token=tok", "tok3n"],
] as const)
  test(`a URL cut by the length cap inside its ${secret === "hunter2" ? "userinfo" : "query"} still shows no secret`, () => {
    // "Error: " plus the filler ends exactly where `part` would be cut at 512 characters.
    const filler = "x".repeat(512 - "Error: ".length - " ".length - part.length);
    const url = "https://agent:hunter2@host.example/stop?token=tok3n#frag";
    const cause = new Error(`${filler} ${url}`);
    const text = describeErrorCauses(new Error("retirement failed", { cause }));
    expect(text).toContain("more characters)");
    for (const leaked of [secret, secret.slice(0, 3), "hunter2", "tok3n", "frag"])
      expect(text).not.toContain(leaked);
  });

test("an unreadable aggregate member is shown as such and the rest are still listed", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const aggregate = new AggregateError([], "cleanup failed");
  const members: unknown[] = [new Error("first"), 0, revoked.proxy, aggregate, new Error("last")];
  Object.defineProperty(members, 1, {
    get() {
      throw new Error("getter");
    },
  });
  Object.defineProperty(aggregate, "errors", { value: members });
  expect(describeErrorCauses(aggregate)).toBe(
    [
      "  - Error: first",
      "  - <unreadable>",
      "  - [object without a string form]",
      "  - AggregateError: cleanup failed",
      "  - Error: last",
    ].join("\n"),
  );
});

test("a leaf error without causes is redacted only when it carries a URL secret", () => {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const plain = new Error("see issue #3, then retry");
    const secret = new Error("stop failed at https://agent:hunter2@stop.example/v1?token=s1#f1");
    const fragment = new Error("stop failed at #access_token=fixture-fragment");
    reportWithCauses("runtime: process controller failed", plain);
    reportWithCauses("runtime: process controller failed", secret);
    reportWithCauses("runtime: process controller failed", fragment);
    expect(spy.mock.calls).toEqual([
      ["runtime: process controller failed", plain],
      [
        "runtime: process controller failed Error: stop failed at https://[redacted]@stop.example/v1?[redacted]#[redacted]",
      ],
      ["runtime: process controller failed Error: stop failed at #[redacted]"],
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("an aggregate past the depth limit counts its members without reading them", () => {
  let reads = 0;
  const hidden: unknown[] = Array.from({ length: 64 });
  for (let index = 0; index < hidden.length; index++) {
    Object.defineProperty(hidden, index, {
      get() {
        reads++;
        return `member ${index}`;
      },
    });
  }
  const deepest = new AggregateError([], "depth 8");
  Object.defineProperty(deepest, "errors", { value: hidden });
  let chain: Error = deepest;
  for (let level = 7; level >= 0; level--) chain = new Error(`depth ${level}`, { cause: chain });
  const text = describeErrorCauses(chain);
  expect(reads).toBe(0);
  expect(text).toContain("depth 8");
  expect(text).toContain("... at least 64 more causes or members not shown");
});
