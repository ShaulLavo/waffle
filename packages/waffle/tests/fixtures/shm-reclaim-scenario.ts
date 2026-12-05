// Runs as PID 1 of a private PID namespace (`unshare -Urpf --mount-proc`), where this scenario's
// processes are the only ones /proc shows, so reclaim's outcome does not depend on the machine.
// Writes the supervised scratch path to $PROBE/shm as soon as it exists, then one JSON line.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const probe = process.env.PROBE!;
const supervisor = resolve(import.meta.dir, "../../scripts/browser-supervisor.ts");
const limitMs = Number(process.env.SCENARIO_LIMIT_MS);

function supervise(suite: string): { probe: string; child: Bun.Subprocess } {
  const own = mkdtempSync(join(probe, "run-"));
  writeFileSync(join(own, "suite.ts"), suite);
  const child = Bun.spawn(
    [process.execPath, supervisor, "2000", process.execPath, join(own, "suite.ts")],
    {
      env: { ...process.env, PROBE: own, STORAGE_SCRATCH_ROOT: join(own, "scratch") },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  return { probe: own, child };
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() >= deadline) throw Error(`${what} within ${limitMs} ms`);
    await Bun.sleep(10);
  }
}

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return false;
  }
}

async function quick(): Promise<void> {
  const code = await supervise("").child.exited;
  if (code !== 0) throw Error(`quick supervisor exited ${code}`);
}

const stalling = `
import { writeFileSync } from "node:fs";
process.once("SIGTERM", () => process.exit(1));
setInterval(() => {}, 1000);
writeFileSync(process.env.PROBE + "/shm", process.env.WAFFLE_BROWSER_SHM_ROOT ?? "");
writeFileSync(process.env.PROBE + "/suite", String(process.pid));
`;

const killed = supervise(stalling);
await until(() => existsSync(join(killed.probe, "suite")), "no suite receipt");
const shm = readFileSync(join(killed.probe, "shm"), "utf8");
writeFileSync(join(probe, "shm"), shm);
const suite = Number(readFileSync(join(killed.probe, "suite"), "utf8"));
// As an owner's deadline does under load: SIGKILL, so the supervisor's cleanup never runs.
process.kill(killed.child.pid, "SIGKILL");
await killed.child.exited;
await quick();
const keptWhileSuiteRuns = existsSync(shm);
process.kill(suite, "SIGKILL");
await until(() => !alive(suite), "suite outlived SIGKILL");
await quick();
console.log(JSON.stringify({ shm, keptWhileSuiteRuns, reclaimedAfter: !existsSync(shm) }));
