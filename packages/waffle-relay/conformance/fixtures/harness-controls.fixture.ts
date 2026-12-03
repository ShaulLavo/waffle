// Control rows for meta/harness.test.ts, run in a child `bun test`. Each one breaks a harness rule
// and must fail; none of them may leave a server, process or scratch directory behind.
import { writeFileSync } from "node:fs";
import { launch, type RunningServer } from "../launcher.ts";
import { onTeardown, row } from "../support/rows.ts";
import { sink, target } from "../support/targets.ts";
import { open } from "../support/websocket.ts";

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

if (control === "falsy-throw")
  row("control.falsy-throw", "throws false", async (context) => {
    context.carrier("websocket");
    // oxlint-disable-next-line no-throw-literal -- the control throws a falsy non-Error on purpose
    throw false;
  });

if (control === "falsy-teardown")
  row("control.falsy-teardown", "its cleanup rejects with undefined", async (context) => {
    context.carrier("websocket");
    onTeardown(() => Promise.reject(undefined));
  });

if (control === "sync-throw-teardown")
  row("control.sync-throw-teardown", "a cleanup throws synchronously", async (context) => {
    context.carrier("websocket");
    onTeardown(() => writeFileSync(process.env.CONTROL_MARKER!, "ran"));
    onTeardown(() => {
      // oxlint-disable-next-line no-throw-literal -- the control throws a falsy non-Error on purpose
      throw false;
    });
  });

if (control === "late-resume") {
  // The first row hits its 500 ms cap; its body would resume at 1500 ms, during the next row, and
  // register cleanup and start a server. The run ends at the cap instead.
  row(
    "control.late-first",
    "resumes after its deadline",
    async (context) => {
      context.carrier("websocket");
      await Bun.sleep(1500);
      onTeardown(async () => writeFileSync(process.env.CONTROL_MARKER!, "ran"));
      await launch({ destinations: [] });
    },
    500,
  );
  row("control.late-next", "runs after the previous row", async (context) => {
    context.carrier("websocket");
  });
}

if (control === "resume-during-teardown")
  // The body returns at once; a continuation it left behind registers cleanup while teardown is
  // still running a slow cleanup.
  row(
    "control.resume-during-teardown",
    "registers cleanup during its teardown",
    async (context) => {
      context.carrier("websocket");
      onTeardown(() => Bun.sleep(400));
      void (async () => {
        await Bun.sleep(100);
        onTeardown(() => writeFileSync(process.env.CONTROL_MARKER!, "ran"));
      })();
    },
  );

if (control === "resume-after-publish") {
  // A continuation of the first row tries to open a socket and start a server after its result
  // was published, while the next row runs.
  row("control.after-first", "creates resources after its result", async (context) => {
    context.carrier("websocket");
    void (async () => {
      await Bun.sleep(500);
      const nowhere = { endpoint: "http://127.0.0.1:9/", origin: "http://127.0.0.1" };
      void open(nowhere as RunningServer, { host: HOST, port: 9 }).catch(() => {});
      await launch({ destinations: [] }).catch(() => {});
    })();
  });
  row("control.after-next", "runs while the first row's continuation resumes", async (context) => {
    context.carrier("websocket");
    await Bun.sleep(3000);
  });
}
