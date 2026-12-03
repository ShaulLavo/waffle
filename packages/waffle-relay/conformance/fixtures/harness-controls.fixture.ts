// Control rows for meta/harness.test.ts, run in a child `bun test`. Each one breaks a harness rule
// and must fail; none of them may leave a server, process or scratch directory behind.
import { launch } from "../launcher.ts";
import { row } from "../support/rows.ts";
import { sink, target } from "../support/targets.ts";

const HOST = "relay.conformance.test";
const control = process.env.CONFORMANCE_CONTROL;

if (control === "leaked-server")
  row("control.leaked-server", "launches a server and never stops it", async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    context.evidence("pid", server.pid);
  });

if (control === "hung")
  row(
    "control.hung",
    "hangs past its cap with a server running",
    async (context) => {
      const destination = await target(sink);
      const server = await launch({ destinations: [destination.destination(HOST)] });
      context.carrier("websocket");
      context.evidence("pid", server.pid);
      await new Promise(() => {});
    },
    3000,
  );

if (control === "no-carrier") row("control.no-carrier", "records no carrier", async () => {});
