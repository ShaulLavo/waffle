// Launches the native-kind server named by WAFFLE_RELAY_SERVER_BIN, stops it with PROBE_SIGNAL
// (default SIGTERM), expecting the PROBE_EXPECT exit status (JSON) when set, and prints the stop's
// outcome, or the launch's failure, as one JSON line. Run by meta/launcher.test.ts in
// a process of its own, so its server selection never reaches rows sharing a test process.
import { launch } from "../launcher.ts";
import { describe } from "../support/describe.ts";

let server: Awaited<ReturnType<typeof launch>>;
try {
  server = await launch({ destinations: [] });
} catch (error) {
  process.stdout.write(JSON.stringify({ launchError: describe(error) }) + "\n");
  process.exit(0);
}
const signal = (process.env.PROBE_SIGNAL ?? "SIGTERM") as NodeJS.Signals;
const expected = process.env.PROBE_EXPECT ? JSON.parse(process.env.PROBE_EXPECT) : undefined;
try {
  process.stdout.write(JSON.stringify({ status: await server.stop(signal, expected) }) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ error: describe(error) }) + "\n");
}
// The stop's hang-cap timer would hold the process for its full length.
process.exit(0);
