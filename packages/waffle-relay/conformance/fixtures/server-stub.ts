// A stand-in server for meta/launcher.test.ts. It binds a listener and a diagnostics port, prints
// the ready line, and on SIGTERM does what STUB_ON_TERM says: `exit` closes and exits 0, `exit1`
// and `exit42` close and exit with that code, `crash` dies by SIGKILL, standing in for a crash such
// as SIGSEGV (Bun handles SIGSEGV itself). With STUB_HELD_PID_FILE set, the reported diagnostics
// port is held by a helper process that outlives the stub (its pid goes to that file, and the test
// kills it), standing in for a server that exits with a reported port still bound. With
// STUB_HELD_OUTPUT_PID_FILE set, a helper that inherits the stub's stdout and stderr holds them for
// 60 s after the stub exits (its pid goes to that file), standing in for a server that leaves a
// process holding its output pipes.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { createInterface } from "node:readline";

const CODES: Record<string, number> = { exit: 0, exit1: 1, exit42: 42 };
const HOLD = `const s = require("node:net").createServer();
s.listen(0, "127.0.0.1", () => console.log(s.address().port));
setTimeout(() => process.exit(0), 60000);`;

const bind = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

/** A diagnostics port held by a detached helper that survives this process. */
async function heldPort(pidFile: string): Promise<number> {
  const helper = spawn(process.execPath, ["-e", HOLD], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  writeFileSync(pidFile, String(helper.pid));
  const lines = createInterface({ input: helper.stdout! });
  const [line] = (await once(lines, "line")) as [string];
  lines.close();
  helper.unref();
  return Number(line);
}

/** A detached helper that inherits this process's output pipes and keeps them open. */
function holdOutput(pidFile: string): void {
  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  writeFileSync(pidFile, String(helper.pid));
  helper.unref();
}

const listen = createServer();
const diagnostics = createServer();
const pidFile = process.env.STUB_HELD_PID_FILE;
const [listenPort, diagnosticsPort] = await Promise.all([
  bind(listen),
  pidFile ? heldPort(pidFile) : bind(diagnostics),
]);
if (process.env.STUB_HELD_OUTPUT_PID_FILE) holdOutput(process.env.STUB_HELD_OUTPUT_PID_FILE);
process.once("SIGTERM", () => {
  const onTerm = process.env.STUB_ON_TERM ?? "exit";
  if (onTerm === "crash") process.kill(process.pid, "SIGKILL");
  listen.close();
  diagnostics.close();
  process.exit(CODES[onTerm] ?? 0);
});
process.stdout.write(
  JSON.stringify({
    event: "ready",
    listen: { host: "127.0.0.1", port: listenPort },
    diagnostics: { host: "127.0.0.1", port: diagnosticsPort },
  }) + "\n",
);
