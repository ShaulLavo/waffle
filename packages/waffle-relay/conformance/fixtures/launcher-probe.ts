// Launches the native-kind server named by WAFFLE_RELAY_SERVER_BIN, stops it with PROBE_SIGNAL
// (default SIGTERM) and prints the stop's outcome as one JSON line. Run by meta/launcher.test.ts in
// a process of its own, so its server selection never reaches rows sharing a test process.
import { launch } from "../launcher.ts";
import { describe } from "../support/describe.ts";

const server = await launch({ destinations: [] });
const signal = (process.env.PROBE_SIGNAL ?? "SIGTERM") as NodeJS.Signals;
try {
  process.stdout.write(JSON.stringify({ status: await server.stop(signal) }) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ error: describe(error) }) + "\n");
}
// The stop's hang-cap timer would hold the process for its full length.
process.exit(0);
