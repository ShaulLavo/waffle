import { dirname, isAbsolute } from "node:path";
import { mkdir } from "node:fs/promises";
import { SafariDriver, type SafariHost } from "./safari-driver.js";
import { runPageSuite, writeResult, type RunOptions, type SuiteAdapter } from "./suite-host.js";
export type NativeOptions = Pick<
  RunOptions,
  "filter" | "startedAt" | "port" | "signal" | "scratchRoot"
>;
/** The process facts the native entry reads. Tests pass stand-ins through `nativeEntry`. */
export type NativeHost = {
  readonly platform: NodeJS.Platform;
  readonly udid: string | undefined;
  /** Stand-ins for the driver's launcher, deadlines and clock. */
  readonly safari?: Partial<SafariHost>;
};
export function nativeMain<R>(
  adapter: SuiteAdapter<R>,
  args: string[],
  options: NativeOptions = {},
): Promise<number> {
  return nativeEntry(adapter, args, options, {
    platform: process.platform,
    udid: process.env.IOS_UDID,
  });
}
/** `nativeMain` with explicit process facts. Internal: the package entry exports only `nativeMain`. */
export async function nativeEntry<R>(
  adapter: SuiteAdapter<R>,
  args: string[],
  options: NativeOptions,
  host: NativeHost,
): Promise<number> {
  const resultPath = args[args.indexOf("--result") + 1];
  if (args.length !== 2 || args[0] !== "--result" || !resultPath || !isAbsolute(resultPath)) {
    console.error(`Usage: ${adapter.suite} ios-safari --result /absolute/result.json`);
    return 3;
  }
  try {
    return await runNative(adapter, resultPath, options, host);
  } catch (error) {
    console.error(`${adapter.suite} host failure: ${String(error)}`);
    return 2;
  }
}
async function runNative<R>(
  adapter: SuiteAdapter<R>,
  resultPath: string,
  options: NativeOptions,
  host: NativeHost,
): Promise<number> {
  const { udid } = host;
  if (
    host.platform !== "darwin" ||
    !udid ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(udid)
  ) {
    await writeResult(resultPath, {
      suite: adapter.suite,
      exit: 3,
      precondition: "Darwin and exact IOS_UDID required; no native resources allocated",
    });
    return 3;
  }
  await mkdir(dirname(resultPath), { recursive: true, mode: 0o700 });
  const result = await runPageSuite(
    adapter,
    (scratch, observeFailure) =>
      new SafariDriver(udid, scratch, observeFailure, {
        ...host.safari,
        driverLogPath: `${resultPath}.safaridriver.log`,
      }),
    {
      resultPath,
      ...options,
    },
  );
  console.log(`${adapter.suite} result: ${resultPath}, exit ${result.exit}`);
  return result.exit;
}
