import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CommandCleanupError, OWNED_CLEANUP_MS, startOwned } from "../scripts/owned-command.ts";
import { generate, pinnedOxfmt } from "../tooling/gpu-stream.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";

// Scaled-down probes for each way a subprocess used to outlive its test. Each uses its own
// budget, because the deadline it provokes on purpose would spend a shared one.
const ownedCommand = resolve(import.meta.dir, "../scripts/owned-command.ts");
const packageRoot = resolve(import.meta.dir, "..");
const linux = process.platform === "linux";

/** A sleep whose argument names it, so the test can find it without a recorded PID. */
function marker(): string {
  return `2999.${Math.floor(Math.random() * 1e6)}`;
}
function procEntries(): string[] {
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
}
function readProc(pid: number | string, file: string): string {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "latin1");
  } catch {
    // Exited between listing and reading.
    return "";
  }
}
function running(name: string): number[] {
  return procEntries()
    .filter((entry) => readProc(entry, "cmdline").split("\0").includes(name))
    .map(Number);
}
/** Room for one short command after the budget reserves its cleanup. */
const probeBudget = (label: string, commandMs: number) =>
  new SubprocessBudget(label, OWNED_CLEANUP_MS + commandMs + 500);

test.skipIf(!linux)(
  "a builder killed before its compiler records a PID still retires the compiler",
  async () => {
    const stalled = marker();
    // The builder starts its compiler as a nested owner, as the GPU builder does, and the
    // compiler stalls before it writes anything.
    const builder = `
      import { startOwned } from ${JSON.stringify(ownedCommand)};
      await startOwned(["sleep", ${JSON.stringify(stalled)}], { timeoutMs: 600_000 }).result;
    `;
    const budget = probeBudget("stall before PID", 1500);
    const started = Date.now();
    const result = await budget.start([process.execPath, "-e", builder], { limitMs: 1500 }).result;
    expect(result.timedOut).toBe(true);
    expect(running(stalled)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(OWNED_CLEANUP_MS + 1500);
  },
  30_000,
);

test.skipIf(!linux)(
  "a hung formatter stops at the generator's deadline",
  async () => {
    const fake = mkdtempSync(join(tmpdir(), "owned-formatter-"));
    const hung = marker();
    writeFileSync(join(fake, "bun"), `#!/bin/sh\nexec sleep ${hung}\n`);
    chmodSync(join(fake, "bun"), 0o755);
    // Long enough for the schema work before the first formatter launch, even on a loaded host.
    const budget = probeBudget("hung formatter", 4000);
    try {
      const started = Date.now();
      const generated = budget.operation(4000, (signal) =>
        generate(packageRoot, true, {
          signal,
          env: { ...process.env, PATH: `${fake}:${process.env.PATH}` },
        }),
      );
      await expect(generated).rejects.toThrow("oxfmt stopped");
      expect(running(hung)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(OWNED_CLEANUP_MS + 4000);
    } finally {
      await budget.removeScratch(fake);
    }
  },
  30_000,
);

test.skipIf(!linux)(
  "a compiler's hung linker child is retired, even in its own session",
  async () => {
    const linker = marker();
    const escaped = marker();
    const budget = probeBudget("hung linker", 1000);
    const result = await budget.start(
      ["sh", "-c", `sleep ${linker} & setsid sleep ${escaped} & wait`],
      { limitMs: 1000 },
    ).result;
    expect(result.timedOut).toBe(true);
    expect(running(linker)).toEqual([]);
    expect(running(escaped)).toEqual([]);
  },
  30_000,
);

test.skipIf(!linux)(
  "serial hangs cost one limit, not one per case",
  async () => {
    const file = new SubprocessBudget("serial discovery", 12_000);
    const started = Date.now();
    const outcomes: string[] = [];
    for (const location of ["plain", "space", "percent", "unicode"]) {
      const hung = marker();
      try {
        await file.child(location, OWNED_CLEANUP_MS + 2000).run(["sleep", hung], { limitMs: 1500 });
        outcomes.push("finished");
      } catch (error) {
        const message = (error as Error).message;
        if (message.includes("did not complete")) outcomes.push("timed out");
        else outcomes.push(message.includes("budget spent") ? "skipped" : "failed");
      }
      expect(running(hung)).toEqual([]);
    }
    expect(outcomes).toEqual(["timed out", "skipped", "skipped", "skipped"]);
    expect(Date.now() - started).toBeLessThan(1500 + OWNED_CLEANUP_MS);
  },
  30_000,
);

test("a stopped command's leader receives one TERM, not one per way it is reached", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "owned-one-term-"));
  const terms = join(scratch, "terms"),
    ready = join(scratch, "ready");
  try {
    // The leader records each TERM, then lingers so a duplicate would run its trap again. A
    // repeated TERM is how many programs are told to skip their own cleanup.
    const command = startOwned(
      [
        "bash",
        "-c",
        `trap 'echo term >> "$TERMS"; sleep 0.3; exit 0' TERM; touch "$READY"; sleep 60 & wait`,
      ],
      {
        env: { ...process.env, TERMS: terms, READY: ready },
        timeoutMs: 100,
        timeoutStartsAfter: (async () => {
          const end = Date.now() + 5000;
          while (!existsSync(ready)) {
            if (Date.now() > end) throw new Error("leader did not start");
            await Bun.sleep(10);
          }
        })(),
      },
    );
    const result = await command.result;
    expect(result.timedOut).toBe(true);
    expect(readFileSync(terms, "utf8")).toBe("term\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 20_000);

test("a group that could not be retired keeps its scratch and fails teardown", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "owned-retained-"));
  const budget = new SubprocessBudget("retained scratch", OWNED_CLEANUP_MS + 1000);
  await expect(
    budget.operation(1000, () =>
      Promise.reject(new CommandCleanupError("group 1 did not disappear")),
    ),
  ).rejects.toThrow("did not disappear");
  // Nothing else starts while an earlier command's processes may still be alive.
  expect(() => budget.start(["true"], { limitMs: 1000 })).toThrow("not retired");
  await expect(budget.removeScratch(scratch)).rejects.toThrow(`Retained ${scratch}`);
  expect(existsSync(scratch)).toBe(true);
  // The probe's own scratch is empty and owned by no process: remove it directly.
  rmSync(scratch, { recursive: true });
}, 10_000);

test.skipIf(!linux)(
  "a leader that outlives SIGKILL is reported within the cleanup reserve",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "owned-unkillable-"));
    const hung = marker();
    const budget = probeBudget("unkillable leader", 500);
    // Signals to the leader are acknowledged but never delivered, like a leader stuck in
    // uninterruptible I/O. Existence checks still see it.
    const kill = process.kill.bind(process);
    let leader = 0;
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (leader && Math.abs(pid) === leader && signal !== 0) return true;
      return kill(pid, signal);
    }) as typeof process.kill;
    const started = Date.now();
    const command = budget.start(["sleep", hung], { limitMs: 500 });
    leader = command.pid;
    try {
      // The deadline spends the budget when it fires, long before cleanup gives up.
      await Bun.sleep(800);
      expect(() => budget.start(["true"], { limitMs: 1000 })).toThrow("budget spent");
      await expect(command.result).rejects.toThrow("outlived SIGKILL");
      expect(Date.now() - started).toBeLessThan(OWNED_CLEANUP_MS + 500);
      // Waits on the leader's exit end with the result instead of outlasting the reserve.
      const exited = await Promise.race([
        command.exited.then(
          () => "exited",
          (error: Error) => error.message,
        ),
        Bun.sleep(1000).then(() => "still waiting"),
      ]);
      expect(exited).toContain("outlived SIGKILL");
      await expect(budget.removeScratch(scratch)).rejects.toThrow(`Retained ${scratch}`);
      expect(existsSync(scratch)).toBe(true);
    } finally {
      process.kill = kill;
      kill(leader, "SIGKILL");
    }
    for (let polls = 0; polls < 100 && running(hung).length; polls++) await Bun.sleep(20);
    expect(running(hung)).toEqual([]);
    rmSync(scratch, { recursive: true });
  },
  30_000,
);

/** pid → [ppid, pgid] for every process, from `/proc/<pid>/stat`. */
function processTable(): Map<number, [number, number]> {
  const table = new Map<number, [number, number]>();
  for (const entry of procEntries()) {
    const stat = readProc(entry, "stat");
    // The command name may hold spaces and parentheses; the fields after it do not.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields.length > 2) table.set(Number(entry), [Number(fields[1]), Number(fields[2])]);
  }
  return table;
}
function descendants(table: Map<number, [number, number]>, root: number): number[] {
  const found = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, [ppid]] of table)
      if (found.has(ppid) && !found.has(pid)) grew = found.add(pid).size > 0;
  }
  found.delete(root);
  return Array.from(found);
}
function comm(pid: number): string {
  return readProc(pid, "comm").trim();
}

test.skipIf(!linux)(
  "real build launches stay inside the outermost owner's group",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "owned-audit-"));
    const functions = Array.from(
      { length: 100 },
      (_, index) =>
        `__attribute__((noinline)) int f${index}(int x){int s=0;for(int j=0;j<x;j++)s+=j%${index + 3}+(s>>3);return s;}`,
    );
    const calls = Array.from({ length: 100 }, (_, index) => `s+=f${index}(c);`).join("");
    writeFileSync(
      join(scratch, "big.c"),
      `${functions.join("\n")}\nint main(int c,char**v){int s=0;${calls}return s&1;}\n`,
    );
    const sdk = process.env.WASI_SDK_PATH;
    // A nested owner, as the fixture builders are, running each real launch style in turn.
    const builder = `
      import { startOwned } from ${JSON.stringify(ownedCommand)};
      const scratch = ${JSON.stringify(scratch)};
      const sdk = ${JSON.stringify(sdk && existsSync(join(sdk, "bin/clang")) ? sdk : "")};
      const launches = [
        [["cc", "-O2", scratch + "/big.c", "-o", scratch + "/big"]],
        [["bun", ${JSON.stringify(pinnedOxfmt())}, "--stdin-filepath", ${JSON.stringify(join(packageRoot, "tooling/audit.ts"))}], "const a  =  1\\n"],
        [["python3", "-c", "import xml.etree.ElementTree"]],
        [[process.execPath, "-e", "await Bun.spawn(['true']).exited"]],
      ];
      if (sdk) launches.push([[sdk + "/bin/clang", "--target=wasm32-wasip1", "-O2", scratch + "/big.c", "-o", scratch + "/big.wasm"]]);
      for (const [command, stdin] of launches) {
        const result = await startOwned(command, { cwd: ${JSON.stringify(packageRoot)}, stdin, output: "pipe", timeoutMs: 120_000 }).result;
        if (result.exitCode !== 0) throw new Error(command[0] + " failed: " + result.stderr);
      }
    `;
    const budget = new SubprocessBudget("launch audit", 150_000);
    const command = budget.start([process.execPath, "-e", builder], { limitMs: 120_000 });
    let done = false;
    const stop = () => (done = true);
    void command.exited.then(stop, stop);
    const seen = new Set<string>();
    const escaped = new Set<string>();
    while (!done) {
      const table = processTable();
      for (const pid of descendants(table, command.pid)) {
        const name = comm(pid);
        if (!name) continue;
        seen.add(name);
        // The group is what teardown confirms everywhere; the token reaches further only on Linux.
        if (table.get(pid)?.[1] !== command.pid) escaped.add(name);
      }
      await Bun.sleep(1);
    }
    try {
      const result = await command.result;
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      // The compiler driver runs long enough to sample, whichever compiler provides `cc`.
      expect(seen.has("cc")).toBe(true);
      expect(Array.from(escaped)).toEqual([]);
    } finally {
      await budget.removeScratch(scratch);
    }
  },
  165_000,
);

test("a finished operation never spends the budget; an overrunning one does", async () => {
  const budget = new SubprocessBudget("operations", OWNED_CLEANUP_MS + 20_000);
  await budget.operation(300, () => Bun.sleep(10));
  // Past the finished operation's old deadline.
  await Bun.sleep(500);
  expect((await budget.run(["true"], { limitMs: 10_000 })).exitCode).toBe(0);
  const overrun = budget.operation(
    300,
    (signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  );
  await expect(overrun).rejects.toThrow("operation did not complete");
  expect(() => budget.start(["true"], { limitMs: 10_000 })).toThrow("budget spent");
}, 30_000);

test("a finished command leaves no timer behind", async () => {
  // Count every timer and sleep the helper arms that has neither fired nor been cleared.
  const script = `
    const armed = new Set();
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      const handle = set((...values) => {
        armed.delete(handle);
        callback(...values);
      }, ms, ...args);
      armed.add(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      armed.delete(handle);
      clear(handle);
    };
    const sleep = Bun.sleep;
    Bun.sleep = (ms) => {
      const token = {};
      armed.add(token);
      return sleep(ms).finally(() => armed.delete(token));
    };
    const { startOwned } = await import(${JSON.stringify(ownedCommand)});
    await startOwned(["true"], { output: "pipe", timeoutMs: 60_000 }).result;
    console.log(armed.size);
  `;
  const budget = probeBudget("drain timer", 20_000);
  const result = await budget.run([process.execPath, "-e", script], { limitMs: 20_000 });
  expect(result.stdout.trim()).toBe("0");
}, 40_000);

test("a failed output read rejects the result without an unhandled rejection", async () => {
  const script = `
    import { startOwned } from ${JSON.stringify(ownedCommand)};
    let unhandled = 0;
    process.on("unhandledRejection", () => unhandled++);
    Response.prototype.text = () => Promise.reject(new Error("pipe read failed"));
    const outcome = await startOwned(["sleep", "0.3"], { output: "pipe", timeoutMs: 60_000 })
      .result.then(() => "resolved", (error) => error.message);
    await Bun.sleep(100);
    process.stderr.write(JSON.stringify({ outcome, unhandled }));
  `;
  const budget = probeBudget("read failure", 20_000);
  const result = await budget.run([process.execPath, "-e", script], { limitMs: 20_000 });
  expect(JSON.parse(result.stderr)).toEqual({ outcome: "pipe read failed", unhandled: 0 });
}, 40_000);
