import {
  SafariDriver,
  type NativeCommandFailure,
  type SafariDriverOptions,
} from "../../testing/page-runner/safari-driver.js";

/** The WebDriver session a test's server stands behind. */
type SessionAnswer = { readonly endpoint: string; readonly id: string };

/**
 * Starts a SafariDriver at `session.endpoint` through `start`, answering only session creation and
 * its timeouts locally. The driver validates the answer, sets its timeouts and keeps its startup
 * bounds as it does against safaridriver; every later request goes to the test's own fetch.
 */
export async function startedSafari(
  session: SessionAnswer,
  udid: string,
  scratch: string,
  observeFailure?: (facts: NativeCommandFailure) => void,
  options: SafariDriverOptions = {},
): Promise<SafariDriver> {
  const forward = options.fetch ?? fetch;
  const timeouts = `/session/${encodeURIComponent(session.id)}/timeouts`;
  const answered = new Set(["POST /session", `POST ${timeouts}`]);
  const created = {
    sessionId: session.id,
    capabilities: {
      browserName: "Safari",
      browserVersion: "26.5",
      platformName: "iOS",
      "safari:useSimulator": true,
      "safari:deviceUDID": udid,
    },
  };
  const driver = new SafariDriver(udid, scratch, observeFailure, {
    ...options,
    launcher: async () => session.endpoint,
    fetch: async (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      if (!answered.has(`${init?.method} ${pathname}`)) return forward(input, init);
      return Response.json({ value: pathname === timeouts ? null : created });
    },
  });
  await driver.start(AbortSignal.timeout(5000));
  return driver;
}
