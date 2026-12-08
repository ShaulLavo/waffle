import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDeterministicTarGz } from "../../../tools/tar-gz.ts";
import { hasSysrootOutputs, wasiSysrootOutputs } from "../../../tools/wasi-libc-install.ts";
import { runOwned } from "../scripts/owned-command.ts";

const repo = resolve(import.meta.dir, "..");
// The SDK build script uses Linux setsid and GNU timeout.
const toolingTest = process.platform === "linux" ? test : test.skip;
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
function kill(pid: number): void {
  if (Math.abs(pid) <= 1) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}
async function ready(path: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error("stub did not start");
    await Bun.sleep(10);
  }
}
function fixture() {
  const root = mkdtempSync(
    join(
      process.env.WASI_LIBC_SCRATCH_ROOT ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()),
      "waffle-libc-tools-",
    ),
  );
  const bin = join(root, "bin"),
    sdk = join(root, "sdk"),
    scratch = join(root, "scratch");
  for (const directory of [bin, join(sdk, "bin"), scratch])
    mkdirSync(directory, { recursive: true });
  const script = (path: string, body: string) =>
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  const marker = `waffle-tmp-probe-${root.split("/").at(-1)}`;
  writeFileSync(join(sdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  script(join(sdk, "bin/clang"), ":");
  script(
    join(bin, "node"),
    `
if [[ -n "\${SETUP_DELAY:-}" ]]; then sleep "$SETUP_DELAY"; fi
if [[ "\${HANG:-0}" == 1 ]]; then
  sleep 60 &
  printf '%s %s' "$$" "$!" > "$PROBE/pids"
  ps -o pgid= -p $$ | tr -d ' ' > "$PROBE/group"
  touch "$PROBE/ready"
  wait "$!"
elif [[ "\${FAIL_INSTALL:-0}" == 1 ]]; then
  exit 1
else
  printf "%s" "\${TMPDIR:-/tmp}" > "$PROBE/tmpdir"
  touch "\${TMPDIR:-/tmp}/$MARKER"
  output="$3"
  mkdir -p "$output/lib/wasm32-wasip1"
  printf 'stub' > "$output/lib/wasm32-wasip1/libc.a"
fi`,
  );
  const env = {
    ...process.env,
    PATH: `${bin}:/usr/bin:/bin`,
    WASI_SDK_PATH: sdk,
    WASI_LIBC_SCRATCH_ROOT: scratch,
    PROBE: root,
    MARKER: marker,
    TMPDIR: undefined,
  };
  const command = ["bash", join(repo, "scripts/build-wasi-libc.sh"), join(root, "output")];
  const cleanup = () => {
    if (existsSync(join(root, "group"))) kill(-Number(readFileSync(join(root, "group"), "utf8")));
    if (existsSync(join(root, "pids")))
      for (const pid of readFileSync(join(root, "pids"), "utf8").split(" ")) kill(Number(pid));
    rmSync(join("/tmp", marker), { force: true });
    rmSync(root, { recursive: true, force: true });
  };
  return { root, scratch, env, command, marker, cleanup };
}

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `standalone libc build ${mode} retires grandchildren before removing scratch`,
    async () => {
      const f = fixture();
      const child = Bun.spawn(f.command, {
        cwd: repo,
        env: {
          ...f.env,
          HANG: "1",
          ...(mode === "timeout" ? { WASI_LIBC_COMMAND_TIMEOUT_SECONDS: "0.2" } : {}),
        },
        stdout: "ignore",
        stderr: "inherit",
      });
      try {
        await ready(join(f.root, "ready"));
        if (mode === "signal") child.kill("SIGTERM");
        expect(await child.exited).not.toBe(0);
        const pids = readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number);
        for (const pid of pids) expect(alive(pid)).toBe(false);
        expect(readdirSync(f.scratch)).toEqual([]);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        f.cleanup();
      }
    },
    10_000,
  );

toolingTest("standalone libc build confines compiler intermediates to owned TMPDIR", async () => {
  const f = fixture();
  try {
    expect(existsSync(join("/tmp", f.marker))).toBe(false);
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: f.env,
      stdout: "ignore",
      stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
    expect(
      readFileSync(join(f.root, "tmpdir"), "utf8").startsWith(`${f.scratch}/waffle-wasi-libc-`),
    ).toBe(true);
    expect(existsSync(join("/tmp", f.marker))).toBe(false);
    expect(readdirSync(f.scratch)).toEqual([]);
  } finally {
    f.cleanup();
  }
});

for (const missing of [["node"], ["timeout"], ["node", "timeout"]])
  toolingTest(`standalone libc build names missing ${missing.join(" and ")}`, async () => {
    const f = fixture();
    try {
      // Only stubs, real setsid and timeout, and what the script runs before its check.
      const bin = join(f.root, "bin");
      for (const tool of ["dirname", "setsid", "timeout"])
        symlinkSync(Bun.which(tool)!, join(bin, tool));
      for (const tool of missing) rmSync(join(bin, tool));
      const child = Bun.spawn([Bun.which("bash")!].concat(f.command.slice(1)), {
        cwd: repo,
        env: { ...f.env, PATH: bin },
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited).toBe(1);
      expect(stderr).toContain(`needs ${missing.join(" ")} on PATH`);
      expect(existsSync(join(f.root, "output"))).toBe(false);
      expect(readdirSync(f.scratch)).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

toolingTest("standalone libc build leaves no partial output on failure", async () => {
  const f = fixture();
  try {
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: { ...f.env, FAIL_INSTALL: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await child.exited).not.toBe(0);
    expect(existsSync(join(f.root, "output"))).toBe(false);
    expect(readdirSync(f.scratch)).toEqual([]);
  } finally {
    f.cleanup();
  }
});

toolingTest(
  "standalone libc build defaults scratch portably and publishes atomically across filesystems",
  async () => {
    const f = fixture();
    const altBase =
      existsSync("/work/tmp") && statSync("/work/tmp").dev !== statSync(tmpdir()).dev
        ? tmpdir()
        : f.scratch;
    const crossScratch = mkdtempSync(join(altBase, "waffle-libc-cross-scratch-"));
    const crossOutput = join(f.root, "cross-sysroot");
    try {
      const tarEntries = wasiSysrootOutputs
        .map((rel) => ({
          path: `sysroot/${rel}`,
          bytes: Buffer.from(`cross:${rel}\n`),
          mode: 0o644,
        }))
        .concat([
          {
            path: "sysroot/share/wasm32-wasip1/sysroot-outputs.txt",
            bytes: Buffer.from(`${wasiSysrootOutputs.join("\n")}\n`),
            mode: 0o644,
          },
        ]);
      const archiveBytes = createDeterministicTarGz(tarEntries);
      const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");
      const archivePath = join(f.root, "fixture-sysroot.tar.gz");
      writeFileSync(archivePath, archiveBytes);

      const isolatedWaffle = join(f.root, "waffle-copy");
      mkdirSync(join(isolatedWaffle, "scripts"), { recursive: true });
      mkdirSync(join(isolatedWaffle, "tooling/program"), { recursive: true });
      writeFileSync(join(isolatedWaffle, "package.json"), '{"type":"module"}\n');
      writeFileSync(
        join(isolatedWaffle, "scripts/build-wasi-libc.sh"),
        readFileSync(join(repo, "scripts/build-wasi-libc.sh")),
        { mode: 0o755 },
      );
      const pin = JSON.parse(readFileSync(join(repo, "scripts/wasi-libc.json"), "utf8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        join(isolatedWaffle, "scripts/wasi-libc.json"),
        `${JSON.stringify({ ...pin, sysrootSha256: archiveSha }, null, 2)}\n`,
      );
      for (const tool of ["tar-gz.ts", "ci-release-download.ts", "wasi-libc-install.ts"]) {
        writeFileSync(
          join(isolatedWaffle, "tooling/program", tool),
          readFileSync(join(repo, "../../tools", tool)),
        );
      }

      const child = Bun.spawn(
        ["bash", join(isolatedWaffle, "scripts/build-wasi-libc.sh"), crossOutput],
        {
          cwd: isolatedWaffle,
          env: {
            ...process.env,
            WASI_SDK_PATH: join(f.root, "sdk"),
            WASI_LIBC_SCRATCH_ROOT: crossScratch,
            WAFFLE_WASI_LIBC_ARCHIVE: archivePath,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited, stderr).toBe(0);
      expect(hasSysrootOutputs(crossOutput)).toBe(true);
      expect(readdirSync(crossScratch)).toEqual([]);

      // Unset WASI_LIBC_SCRATCH_ROOT uses portable fallback cleanly.
      const defaultOut = join(f.root, "default-scratch-sysroot");
      const defaultChild = Bun.spawn(
        ["bash", join(isolatedWaffle, "scripts/build-wasi-libc.sh"), defaultOut],
        {
          cwd: isolatedWaffle,
          env: {
            ...process.env,
            WASI_SDK_PATH: join(f.root, "sdk"),
            WASI_LIBC_SCRATCH_ROOT: undefined,
            TMPDIR: crossScratch,
            WAFFLE_WASI_LIBC_ARCHIVE: archivePath,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const defaultStderr = await new Response(defaultChild.stderr).text();
      expect(await defaultChild.exited, defaultStderr).toBe(0);
      expect(hasSysrootOutputs(defaultOut)).toBe(true);
    } finally {
      rmSync(crossScratch, { recursive: true, force: true });
      f.cleanup();
    }
  },
);

toolingTest("standalone libc build names an unusable scratch root", async () => {
  const f = fixture();
  try {
    const scratch = join(f.root, "absent");
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: { ...f.env, WASI_LIBC_SCRATCH_ROOT: scratch },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(stderr).toContain(`Scratch root is not a writable directory: ${scratch}`);
  } finally {
    f.cleanup();
  }
});

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `owned test command ${mode} terminates its whole process group`,
    async () => {
      const f = fixture(),
        controller = new AbortController();
      // The direct shell waits for a real grandchild, rather than sleeping itself.
      const command = [
        "bash",
        "-c",
        'sleep 60 & printf "%s %s" "$$" "$!" > "$PROBE/pids"; ps -o pgid= -p $$ | tr -d " " > "$PROBE/group"; touch "$PROBE/ready"; wait',
      ];
      const started = ready(join(f.root, "ready"));
      const running = runOwned(command, {
        cwd: repo,
        env: f.env,
        signal: controller.signal,
        timeoutMs: mode === "timeout" ? 200 : 5000,
        timeoutStartsAfter: started,
      });
      // Attach rejection handling before waiting for the stub's readiness.
      const result = running.then(
        () => null,
        (error) => error,
      );
      try {
        await started;
        if (mode === "signal") controller.abort();
        expect(await result).toBeInstanceOf(Error);
        for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
          expect(alive(pid)).toBe(false);
      } finally {
        controller.abort();
        await result;
        f.cleanup();
      }
    },
    10_000,
  );

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `test runner ${mode} also retires the standalone build's nested group`,
    async () => {
      const f = fixture(),
        controller = new AbortController();
      // Setup deliberately exceeds the deadline: only time after CMake readiness counts.
      const started = ready(join(f.root, "ready"));
      const result = runOwned(f.command, {
        cwd: repo,
        env: { ...f.env, HANG: "1", SETUP_DELAY: "0.35" },
        signal: controller.signal,
        timeoutMs: mode === "timeout" ? 200 : 5000,
        timeoutStartsAfter: started,
      }).then(
        () => null,
        (error) => error,
      );
      try {
        await started;
        if (mode === "signal") controller.abort();
        expect(await result).toBeInstanceOf(Error);
        for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
          expect(alive(pid)).toBe(false);
        expect(readdirSync(f.scratch)).toEqual([]);
      } finally {
        controller.abort();
        await result;
        f.cleanup();
      }
    },
    10_000,
  );

toolingTest(
  "owned command escalates when its process group ignores TERM",
  async () => {
    const f = fixture();
    const started = ready(join(f.root, "ready"));
    const result = runOwned(
      [
        "bash",
        "-c",
        'trap "" TERM; sleep 60 & printf "%s %s" "$$" "$!" > "$PROBE/pids"; ps -o pgid= -p $$ | tr -d " " > "$PROBE/group"; touch "$PROBE/ready"; wait',
      ],
      { cwd: repo, env: f.env, timeoutMs: 100, timeoutStartsAfter: started },
    ).then(
      () => null,
      (error) => error,
    );
    try {
      expect(await result).toBeInstanceOf(Error);
      for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
        expect(alive(pid)).toBe(false);
    } finally {
      await result;
      f.cleanup();
    }
  },
  10_000,
);

toolingTest("owned command retires a background descendant after its leader succeeds", async () => {
  const f = fixture();
  try {
    await runOwned(
      [
        "bash",
        "-c",
        'sleep 60 & printf "%s %s" "$$" "$!" > "$PROBE/pids"; ps -o pgid= -p $$ | tr -d " " > "$PROBE/group"',
      ],
      { cwd: repo, env: f.env },
    );
    for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
      expect(alive(pid)).toBe(false);
  } finally {
    f.cleanup();
  }
});
