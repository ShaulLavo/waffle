import { expect } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { launch, launchWith } from "../launcher.ts";
import { nativeLauncher } from "../launchers/native.ts";
import { expectClean, onTeardown, row } from "../support/rows.ts";

row(
  "g1.startup.bind-rollback",
  "listener conflict exits before readiness and permits restart",
  async (context) => {
    context.carrier("websocket");
    context.carrier("webtransport");
    const occupied = createServer();
    occupied.listen(0, "127.0.0.1");
    onTeardown(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
    await once(occupied, "listening");
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected a bound TCP port");
    const diagnostics = { host: address.address, port: address.port };

    const launcher = nativeLauncher();
    const attempted = launchWith(
      { destinations: [], webtransport: true },
      {
        ...launcher,
        plan: (config, scratch) => launcher.plan({ ...config, diagnostics }, scratch),
      },
    );
    await expect(attempted).rejects.toThrow(
      `cannot listen on ${diagnostics.host}:${diagnostics.port}`,
    );
    expect(occupied.listening).toBe(true);

    const server = await launch({ destinations: [], webtransport: true });
    expect(server.ready.webtransport?.port).toBeGreaterThan(0);
    await expectClean(server);
    await server.stop();
  },
);
