import { expect, spyOn, test } from "bun:test"
import { BrowserRunnerLifecycle } from "../../testing/browser-runner-lifecycle.js"
import { BrowserObservation, requestEvent } from "../../testing/page-runner/browser-observation.js"
import { HostConsumers } from "../../testing/page-runner/owned-consumers.js"
import { LocalBrowserDriver } from "../../testing/page-runner/local-browser-driver.js"
import { SafariDriver } from "../../testing/page-runner/safari-driver.js"
import { startedSafari } from "./started-safari.js"

async function failedObservation(reason: unknown): Promise<BrowserObservation> {
  const ledger = new BrowserObservation("page", new HostConsumers(), async () => {})
  ledger.onRequest(() => Promise.reject(reason))
  ledger.requested(
    requestEvent(
      "Network.requestWillBeSent",
      {
        timestamp: 1,
        requestId: "request",
        frameId: "frame",
        loaderId: "loader",
        request: { url: "https://owned.test/request" },
      },
      1,
    ),
  )
  await ledger.failure
  return ledger
}

for (const reason of [undefined, null, false, 0, ""]) {
  test(`local cleanup retains falsy callback rejection ${String(reason)} and contains the browser`, async () => {
    const ledger = await failedObservation(reason)
    const driver = new LocalBrowserDriver("chromium", "/unused/no-browser", undefined, {
      observations: new Map([["owned", ledger]]),
    })
    const close = spyOn(BrowserRunnerLifecycle.prototype, "close").mockResolvedValue()
    try {
      const result = await driver.stop()
      expect(close).toHaveBeenCalledTimes(1)
      expect(result.session.status).toBe("unconfirmed")
      expect(result.launcher.status).toBe("unconfirmed")
      expect(driver.stop()).toBe(driver.stop())
    } finally {
      await driver.stop()
      close.mockRestore()
    }
  })

  test(`Safari cleanup retains falsy callback rejection ${String(reason)} and deletes its session`, async () => {
    const ledger = await failedObservation(reason)
    const commands: string[] = []
    const driver = await startedSafari(
      { endpoint: "http://127.0.0.1:1", id: "cpu-owned-session" },
      "10128D70-92A7-4626-9CE5-1537CF27BE84",
      "/unused/no-native",
      undefined,
      {
        observations: new Map([["owned", ledger]]),
        async fetch(input, init) {
          commands.push(
            `${init?.method} ${new URL(input instanceof Request ? input.url : input).pathname}`,
          )
          return Response.json({ value: null })
        },
      },
    )
    const result = await driver.stop()
    expect(commands).toEqual(["DELETE /session/cpu-owned-session"])
    expect(result.session.status).toBe("unconfirmed")
    expect(result.session.detail).toContain("Inspector observation cleanup unconfirmed:")
    expect(result.launcher.status).toBe("not-created")
    expect(driver.stop()).toBe(driver.stop())
  })
}

/** The first observation throws before it returns a promise; the second records its stop. */
function syncFailingObservations(stopped: string[]) {
  return new Map([
    [
      "first",
      {
        stop(): Promise<void> {
          stopped.push("first")
          throw new Error("first stop threw")
        },
      },
    ],
    [
      "second",
      {
        async stop() {
          stopped.push("second")
          throw new Error("second stop rejected")
        },
      },
    ],
  ])
}

test("a synchronous observation stop failure still stops every later Playwright observation", async () => {
  const stopped: string[] = []
  const close = spyOn(BrowserRunnerLifecycle.prototype, "close").mockResolvedValue()
  try {
    const driver = new LocalBrowserDriver("chromium", "/unused/no-browser", undefined, {
      observations: syncFailingObservations(stopped),
    })
    const result = await driver.stop()
    expect(stopped).toEqual(["first", "second"])
    expect(close).toHaveBeenCalledTimes(1)
    expect(result.session.status).toBe("unconfirmed")
    const tree: unknown = JSON.parse(result.session.detail.split("; browser root ")[0]!)
    expect(tree).toMatchObject({
      name: "AggregateError",
      errors: [{ message: "first stop threw" }, { message: "second stop rejected" }],
    })
  } finally {
    close.mockRestore()
  }
})

test("a synchronous observation stop failure still stops every later Safari observation", async () => {
  const stopped: string[] = []
  const commands: string[] = []
  const driver = await startedSafari(
    { endpoint: "http://127.0.0.1:1", id: "cpu-owned-session" },
    "10128D70-92A7-4626-9CE5-1537CF27BE84",
    "/unused/no-native",
    undefined,
    {
      observations: syncFailingObservations(stopped),
      async fetch(input, init) {
        commands.push(
          `${init?.method} ${new URL(input instanceof Request ? input.url : input).pathname}`,
        )
        return Response.json({ value: null })
      },
    },
  )
  const result = await driver.stop()
  expect(stopped).toEqual(["first", "second"])
  expect(commands).toEqual(["DELETE /session/cpu-owned-session"])
  expect(result.session.status).toBe("unconfirmed")
  const detail = result.session.detail
  expect(detail).toContain("first stop threw")
  expect(detail.indexOf("first stop threw")).toBeLessThan(detail.indexOf("second stop rejected"))
})

test("Safari start validates the launched session like any created session", async () => {
  const driver = new SafariDriver(
    "10128D70-92A7-4626-9CE5-1537CF27BE84",
    "/unused/no-native",
    undefined,
    {
      launcher: async () => "http://127.0.0.1:1",
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname
        if (init?.method === "POST" && path === "/session")
          return Response.json({
            value: {
              sessionId: "foreign-device-session",
              capabilities: {
                browserName: "Safari",
                browserVersion: "26.5",
                platformName: "iOS",
                "safari:useSimulator": true,
                "safari:deviceUDID": "another-device",
              },
            },
          })
        return Response.json({ value: null })
      },
    },
  )
  await expect(driver.start(AbortSignal.timeout(5000))).rejects.toThrow()
  expect(() => driver.connection()).toThrow("No validated attached session")
  expect((await driver.stop()).session.status).toBe("confirmed")
})

test("Safari start refuses a launcher endpoint that is not explicit loopback HTTP", async () => {
  const driver = new SafariDriver(
    "10128D70-92A7-4626-9CE5-1537CF27BE84",
    "/unused/no-native",
    undefined,
    {
      launcher: async () => "http://example.test:4444",
      fetch: () => Promise.reject(new Error("no request may leave")),
    },
  )
  await expect(driver.start(AbortSignal.timeout(5000))).rejects.toThrow(
    "Control endpoint must be an explicit loopback HTTP port",
  )
})

test("an observation failure that cannot be serialized still leaves Safari cleanup complete", async () => {
  const commands: string[] = []
  // Serializing copies enumerable fields, so this reason's getter throws there; its text reads.
  const hostile = {
    toString: () => "hostile observation failure",
    get detail(): never {
      throw new Error("detail read")
    },
  }
  const observations = new Map([
    ["first", { stop: () => Promise.reject(hostile) }],
    ["second", { stop: () => Promise.reject(new Error("second observation failure")) }],
  ])
  const driver = await startedSafari(
    { endpoint: "http://127.0.0.1:1", id: "cpu-owned-session" },
    "10128D70-92A7-4626-9CE5-1537CF27BE84",
    "/unused/no-native",
    undefined,
    {
      observations,
      async fetch(input, init) {
        commands.push(
          `${init?.method} ${new URL(input instanceof Request ? input.url : input).pathname}`,
        )
        return Response.json({ value: null })
      },
    },
  )
  const result = await driver.stop()
  expect(commands).toEqual(["DELETE /session/cpu-owned-session"])
  expect(result.session.status).toBe("unconfirmed")
  expect(result.session.detail).toContain("hostile observation failure")
  expect(result.session.detail).toContain("second observation failure")
  expect(result.launcher.status).toBe("not-created")
})
