// Control rows for meta/harness.test.ts, run in a child `bun test` under conformance/run.ts. Each
// one breaks a harness rule. A row failure fails the row; an anomaly (a hang, a failing or stalled
// cleanup, anything created or registered after its row ended) writes FATAL and exits 1 at once,
// and the wrapper removes whatever the process left.
import { AsyncResource } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import { launch } from "../launcher.ts";
import { fatal, onTeardown, row } from "../support/rows.ts";
import { sink, target } from "../support/targets.ts";

const HOST = "relay.conformance.test";
const control = process.env.CONFORMANCE_CONTROL;
const marker = (text: string) => writeFileSync(process.env.CONTROL_MARKER!, text);

if (control === "leaked-server")
  row("control.leaked-server", "launches a server and never stops it", async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    context.evidence("pid", server.pid);
  });

if (control === "fatal-with-relay")
  row(
    "control.fatal-with-relay",
    "ends the run while a server and its scratch exist",
    async (context) => {
      const destination = await target(sink);
      const server = await launch({ destinations: [destination.destination(HOST)] });
      context.carrier("websocket");
      marker(String(server.pid));
      fatal("control: anomaly with a live relay");
    },
  );

if (control === "passing")
  row("control.passing", "passes", async (context) => {
    context.carrier("websocket");
  });

if (control === "bigint-evidence")
  row("control.bigint-evidence", "records evidence JSON cannot serialize", async (context) => {
    context.carrier("websocket");
    context.evidence("count", 1n);
  });

if (control === "no-carrier") row("control.no-carrier", "records no carrier", async () => {});

if (control === "falsy-throw")
  row("control.falsy-throw", "throws false", async (context) => {
    context.carrier("websocket");
    // oxlint-disable-next-line no-throw-literal -- the control throws a falsy non-Error on purpose
    throw false;
  });

/** Thrown values that are hard to format: no toString, a throwing one, a revoked proxy. */
const awkward: Record<string, () => unknown> = {
  falsy: () => undefined,
  "null-prototype": () => Object.create(null),
  "throwing-tostring": () => ({
    toString() {
      throw new Error("no toString");
    },
  }),
  "revoked-proxy": () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  },
  "throwing-message": () =>
    Object.defineProperty(new Error("hidden"), "message", {
      get() {
        throw new Error("no message");
      },
    }),
};

if (control === "cleanup-throws")
  row("control.cleanup-throws", "a cleanup throws an awkward value", async (context) => {
    context.carrier("websocket");
    const value = awkward[process.env.CONTROL_VALUE!]!();
    onTeardown(() => {
      throw value;
    });
  });

if (control === "late-resume") {
  // The first row hits its 500 ms cap; its body would resume at 1500 ms and start a server.
  row(
    "control.late-first",
    "resumes after its deadline",
    async (context) => {
      context.carrier("websocket");
      await Bun.sleep(1500);
      await launch({ destinations: [] });
    },
    500,
  );
  row("control.late-next", "must never start", async (context) => {
    context.carrier("websocket");
    marker("started");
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
        onTeardown(() => {});
      })();
    },
  );

if (control === "late-after-result") {
  // A continuation of the first row creates a target after its result, while the next row runs.
  row("control.after-first", "creates a target after its result", async (context) => {
    context.carrier("websocket");
    void (async () => {
      await Bun.sleep(500);
      await target(sink).catch(() => {});
    })();
  });
  row("control.after-next", "runs while the first row's continuation resumes", async (context) => {
    context.carrier("websocket");
    await Bun.sleep(3000);
  });
  row("control.after-last", "must never start", async (context) => {
    context.carrier("websocket");
    marker("started");
  });
}

if (control === "late-in-serialization") {
  // Evidence whose toJSON, bound to the row, registers cleanup while the result is serialized.
  row("control.serialize-late", "registers cleanup from its evidence", async (context) => {
    context.carrier("websocket");
    const register = AsyncResource.bind(() => onTeardown(() => {}));
    context.evidence("diagnostic", {
      toJSON() {
        register();
        return "serialized";
      },
    });
  });
  row("control.serialize-next", "must never start", async (context) => {
    context.carrier("websocket");
    marker("started");
  });
}

if (control === "stalled-cleanup") {
  row("control.stall-first", "its cleanup never settles", async (context) => {
    context.carrier("websocket");
    onTeardown(() => new Promise(() => {}));
  });
  row("control.stall-next", "must never start", async (context) => {
    context.carrier("websocket");
    marker("started");
  });
}

if (control === "stalled-timeout") {
  // Past its 25 ms cap with a cleanup that never settles: the process exits at the cap.
  row(
    "control.stall-timeout",
    "hangs with a cleanup that never settles",
    async (context) => {
      context.carrier("websocket");
      onTeardown(() => new Promise(() => {}));
      await new Promise(() => {});
    },
    25,
  );
  row("control.stall-timeout-next", "must never start", async (context) => {
    context.carrier("websocket");
    marker("started");
  });
}

if (control === "named-wait") {
  // Past its 500 ms cap inside a harness wait: the FATAL line names the wait it was blocked on.
  row(
    "control.named-wait",
    "waits for a connection that never comes",
    async (context) => {
      context.carrier("websocket");
      const destination = await target(sink);
      await destination.waitAccepted(1, 60_000);
    },
    500,
  );
}
