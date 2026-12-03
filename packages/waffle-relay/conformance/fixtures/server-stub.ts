// A stand-in server for meta/launcher.test.ts. It binds a listener and a diagnostics port, prints
// the ready line, and on SIGTERM does what STUB_ON_TERM says: `exit` closes and exits 0, `exit42`
// closes and exits 42, `crash` dies by SIGKILL, standing in for a crash such as SIGSEGV (Bun
// handles SIGSEGV itself).
import { createServer, type AddressInfo, type Server } from "node:net";

const listen = createServer();
const diagnostics = createServer();
const bind = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
const [listenPort, diagnosticsPort] = await Promise.all([bind(listen), bind(diagnostics)]);
process.once("SIGTERM", () => {
  if (process.env.STUB_ON_TERM === "crash") process.kill(process.pid, "SIGKILL");
  listen.close();
  diagnostics.close();
  process.exit(process.env.STUB_ON_TERM === "exit42" ? 42 : 0);
});
process.stdout.write(
  JSON.stringify({
    event: "ready",
    listen: { host: "127.0.0.1", port: listenPort },
    diagnostics: { host: "127.0.0.1", port: diagnosticsPort },
  }) + "\n",
);
