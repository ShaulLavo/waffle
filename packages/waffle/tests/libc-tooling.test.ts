import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { createDeterministicTarGz, readDeterministicTarGzEntries } from "../../../tools/tar-gz.ts"
import {
  hasSysrootOutputs,
  installWasiLibcSysroot,
  parseWasiLibcPin,
  wasiSysrootOutputs,
  type WasiTarget,
} from "../../../tools/wasi-libc-install.ts"
import { runOwned } from "../scripts/owned-command.ts"

const repo = resolve(import.meta.dir, "..")
const pinText = readFileSync(join(repo, "scripts/wasi-libc.json"), "utf8")
const pin = parseWasiLibcPin(pinText)

/** The real pin with one sysroot's SHA-256 replaced, for fixture archives. */
function pinWithSysrootSha(sha256: string, target: WasiTarget = "wasm32-wasip1"): string {
  const raw = JSON.parse(pinText) as { sysroots: Record<string, Record<string, string>> }
  const sysroots = { ...raw.sysroots, [target]: { ...raw.sysroots[target], sha256 } }
  return `${JSON.stringify({ ...raw, sysroots }, null, 2)}\n`
}
// The SDK build script uses Linux setsid and GNU timeout.
const toolingTest = process.platform === "linux" ? test : test.skip
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}
function kill(pid: number): void {
  if (Math.abs(pid) <= 1) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {}
}
async function ready(path: string): Promise<void> {
  const end = Date.now() + 5000
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error("stub did not start")
    await Bun.sleep(10)
  }
}
/**
 * Writable directories that may sit on another filesystem than the fixture root: the system
 * temporary directory, the POSIX ones, and the RAM-backed /dev/shm that Linux mounts separately.
 */
const CROSS_DEVICE_CANDIDATES = [tmpdir(), "/tmp", "/var/tmp", "/dev/shm"]

function writableOnOtherDevice(path: string): string | undefined {
  const device = statSync(path).dev
  return CROSS_DEVICE_CANDIDATES.find((candidate) => {
    try {
      accessSync(candidate, constants.W_OK)
      return statSync(candidate).dev !== device
    } catch {
      return false
    }
  })
}

function fixture() {
  const root = mkdtempSync(
    join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "waffle-libc-tools-"),
  )
  const bin = join(root, "bin"),
    sdk = join(root, "sdk"),
    scratch = join(root, "scratch")
  for (const directory of [bin, join(sdk, "bin"), scratch])
    mkdirSync(directory, { recursive: true })
  const script = (path: string, body: string) =>
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 })
  const marker = `waffle-tmp-probe-${root.split("/").at(-1)}`
  writeFileSync(join(sdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n")
  script(join(sdk, "bin/clang"), ":")
  script(
    join(bin, "node"),
    `
if [[ -n "\${SETUP_DELAY:-}" ]]; then sleep "$SETUP_DELAY"; fi
if [[ "\${HANG:-0}" == 1 ]]; then
  if [[ -n "\${WAFFLE_WASI_LIBC_STAGE_DIR:-}" ]]; then
    mkdir -p "$WAFFLE_WASI_LIBC_STAGE_DIR/lib/wasm32-wasip1"
    printf 'partial' > "$WAFFLE_WASI_LIBC_STAGE_DIR/lib/wasm32-wasip1/libc.a"
  fi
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
  [[ "$2 $3" == "--target wasm32-wasip1" ]]
  output="$5"
  mkdir -p "$output/lib/wasm32-wasip1"
  printf 'stub' > "$output/lib/wasm32-wasip1/libc.a"
fi`,
  )
  const env = {
    ...process.env,
    PATH: `${bin}:/usr/bin:/bin`,
    WASI_SDK_PATH: sdk,
    WASI_LIBC_SCRATCH_ROOT: scratch,
    PROBE: root,
    MARKER: marker,
    TMPDIR: undefined,
  }
  const command = ["bash", join(repo, "scripts/build-wasi-libc.sh"), join(root, "output")]
  const cleanup = () => {
    if (existsSync(join(root, "group"))) kill(-Number(readFileSync(join(root, "group"), "utf8")))
    if (existsSync(join(root, "pids")))
      for (const pid of readFileSync(join(root, "pids"), "utf8").split(" ")) kill(Number(pid))
    rmSync(join("/tmp", marker), { force: true })
    rmSync(root, { recursive: true, force: true })
  }
  return { root, scratch, env, command, marker, cleanup }
}

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `standalone libc build ${mode} retires grandchildren before removing scratch`,
    async () => {
      const f = fixture()
      const child = Bun.spawn(f.command, {
        cwd: repo,
        env: {
          ...f.env,
          HANG: "1",
          ...(mode === "timeout" ? { WASI_LIBC_COMMAND_TIMEOUT_SECONDS: "0.2" } : {}),
        },
        stdout: "ignore",
        stderr: "inherit",
      })
      try {
        await ready(join(f.root, "ready"))
        if (mode === "signal") child.kill("SIGTERM")
        expect(await child.exited).not.toBe(0)
        const pids = readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number)
        for (const pid of pids) expect(alive(pid)).toBe(false)
        expect(readdirSync(f.scratch)).toEqual([])
        expect(readdirSync(f.root).filter((entry) => entry.includes("install-stage"))).toEqual([])
        expect(existsSync(join(f.root, "output"))).toBe(false)
      } finally {
        child.kill("SIGKILL")
        await child.exited
        f.cleanup()
      }
    },
    10_000,
  )

toolingTest("standalone libc build confines compiler intermediates to owned TMPDIR", async () => {
  const f = fixture()
  try {
    expect(existsSync(join("/tmp", f.marker))).toBe(false)
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: f.env,
      stdout: "ignore",
      stderr: "inherit",
    })
    expect(await child.exited).toBe(0)
    expect(
      readFileSync(join(f.root, "tmpdir"), "utf8").startsWith(`${f.scratch}/waffle-wasi-libc-`),
    ).toBe(true)
    expect(existsSync(join("/tmp", f.marker))).toBe(false)
    expect(readdirSync(f.scratch)).toEqual([])
  } finally {
    f.cleanup()
  }
})

for (const missing of [["node"], ["python3"], ["timeout"], ["node", "timeout"]])
  toolingTest(`standalone libc build names missing ${missing.join(" and ")}`, async () => {
    const f = fixture()
    try {
      // Only stubs, real python3/setsid/timeout, and what the script runs before its check.
      const bin = join(f.root, "bin")
      for (const tool of ["dirname", "python3", "setsid", "timeout"])
        symlinkSync(Bun.which(tool)!, join(bin, tool))
      for (const tool of missing) rmSync(join(bin, tool))
      const child = Bun.spawn([Bun.which("bash")!].concat(f.command.slice(1)), {
        cwd: repo,
        env: { ...f.env, PATH: bin },
        stdout: "ignore",
        stderr: "pipe",
      })
      const stderr = await new Response(child.stderr).text()
      expect(await child.exited).toBe(1)
      expect(stderr).toContain(`needs ${missing.join(" ")} on PATH`)
      expect(existsSync(join(f.root, "output"))).toBe(false)
      expect(readdirSync(f.scratch)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

toolingTest("standalone libc build leaves no partial output on failure", async () => {
  const f = fixture()
  try {
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: { ...f.env, FAIL_INSTALL: "1" },
      stdout: "ignore",
      stderr: "pipe",
    })
    expect(await child.exited).not.toBe(0)
    expect(existsSync(join(f.root, "output"))).toBe(false)
    expect(readdirSync(f.scratch)).toEqual([])
  } finally {
    f.cleanup()
  }
})

toolingTest(
  "standalone libc build defaults scratch portably and publishes atomically across filesystems",
  async () => {
    const f = fixture()
    const otherFilesystem = writableOnOtherDevice(f.root)
    if (otherFilesystem === undefined)
      console.warn(
        `No writable directory among ${CROSS_DEVICE_CANDIDATES.join(", ")} is on another filesystem than ${f.root}; this run publishes within one filesystem.`,
      )
    const crossScratch = mkdtempSync(
      join(otherFilesystem ?? f.scratch, "waffle-libc-cross-scratch-"),
    )
    const crossOutput = join(f.root, "cross-sysroot")
    try {
      if (otherFilesystem !== undefined)
        expect(statSync(crossScratch).dev).not.toBe(statSync(f.root).dev)
      const tarEntries = wasiSysrootOutputs()
        .map((rel) => ({
          path: `sysroot/${rel}`,
          bytes: Buffer.from(`cross:${rel}\n`),
          mode: 0o644,
        }))
        .concat([
          {
            path: "sysroot/share/wasm32-wasip1/sysroot-outputs.txt",
            bytes: Buffer.from(`${wasiSysrootOutputs().join("\n")}\n`),
            mode: 0o644,
          },
        ])
      const archiveBytes = createDeterministicTarGz(tarEntries)
      const archiveSha = createHash("sha256").update(archiveBytes).digest("hex")
      const archivePath = join(f.root, "fixture-sysroot.tar.gz")
      writeFileSync(archivePath, archiveBytes)

      const isolatedWaffle = join(f.root, "waffle-copy")
      mkdirSync(join(isolatedWaffle, "scripts"), { recursive: true })
      mkdirSync(join(isolatedWaffle, "tooling/program"), { recursive: true })
      writeFileSync(join(isolatedWaffle, "package.json"), '{"type":"module"}\n')
      writeFileSync(
        join(isolatedWaffle, "scripts/build-wasi-libc.sh"),
        readFileSync(join(repo, "scripts/build-wasi-libc.sh")),
        { mode: 0o755 },
      )
      writeFileSync(join(isolatedWaffle, "scripts/wasi-libc.json"), pinWithSysrootSha(archiveSha))
      for (const tool of ["tar-gz.ts", "ci-release-download.ts", "wasi-libc-install.ts"]) {
        writeFileSync(
          join(isolatedWaffle, "tooling/program", tool),
          readFileSync(join(repo, "../../tools", tool)),
        )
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
      )
      const stderr = await new Response(child.stderr).text()
      expect(await child.exited, stderr).toBe(0)
      expect(hasSysrootOutputs(crossOutput)).toBe(true)
      expect(readdirSync(crossScratch)).toEqual([])

      // Unset WASI_LIBC_SCRATCH_ROOT uses portable fallback cleanly.
      const defaultOut = join(f.root, "default-scratch-sysroot")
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
      )
      const defaultStderr = await new Response(defaultChild.stderr).text()
      expect(await defaultChild.exited, defaultStderr).toBe(0)
      expect(hasSysrootOutputs(defaultOut)).toBe(true)
    } finally {
      rmSync(crossScratch, { recursive: true, force: true })
      f.cleanup()
    }
  },
)

toolingTest("standalone libc build names an unusable scratch root", async () => {
  const f = fixture()
  try {
    const scratch = join(f.root, "absent")
    const child = Bun.spawn(f.command, {
      cwd: repo,
      env: { ...f.env, WASI_LIBC_SCRATCH_ROOT: scratch },
      stdout: "ignore",
      stderr: "pipe",
    })
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited).toBe(1)
    expect(stderr).toContain(`Scratch root is not a writable directory: ${scratch}`)
  } finally {
    f.cleanup()
  }
})

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `owned test command ${mode} terminates its whole process group`,
    async () => {
      const f = fixture(),
        controller = new AbortController()
      // The direct shell waits for a real grandchild, rather than sleeping itself.
      const command = [
        "bash",
        "-c",
        'sleep 60 & printf "%s %s" "$$" "$!" > "$PROBE/pids"; ps -o pgid= -p $$ | tr -d " " > "$PROBE/group"; touch "$PROBE/ready"; wait',
      ]
      const started = ready(join(f.root, "ready"))
      const running = runOwned(command, {
        cwd: repo,
        env: f.env,
        signal: controller.signal,
        timeoutMs: mode === "timeout" ? 200 : 5000,
        timeoutStartsAfter: started,
      })
      // Attach rejection handling before waiting for the stub's readiness.
      const result = running.then(
        () => null,
        (error) => error,
      )
      try {
        await started
        if (mode === "signal") controller.abort()
        expect(await result).toBeInstanceOf(Error)
        for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
          expect(alive(pid)).toBe(false)
      } finally {
        controller.abort()
        await result
        f.cleanup()
      }
    },
    10_000,
  )

for (const mode of ["signal", "timeout"] as const)
  toolingTest(
    `test runner ${mode} also retires the standalone build's nested group`,
    async () => {
      const f = fixture(),
        controller = new AbortController()
      // Setup deliberately exceeds the deadline: only time after CMake readiness counts.
      const started = ready(join(f.root, "ready"))
      const result = runOwned(f.command, {
        cwd: repo,
        env: { ...f.env, HANG: "1", SETUP_DELAY: "0.35" },
        signal: controller.signal,
        timeoutMs: mode === "timeout" ? 200 : 5000,
        timeoutStartsAfter: started,
      }).then(
        () => null,
        (error) => error,
      )
      try {
        await started
        if (mode === "signal") controller.abort()
        expect(await result).toBeInstanceOf(Error)
        for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
          expect(alive(pid)).toBe(false)
        expect(readdirSync(f.scratch)).toEqual([])
        expect(readdirSync(f.root).filter((entry) => entry.includes("install-stage"))).toEqual([])
        expect(existsSync(join(f.root, "output"))).toBe(false)
      } finally {
        controller.abort()
        await result
        f.cleanup()
      }
    },
    10_000,
  )

toolingTest(
  "owned command escalates when its process group ignores TERM",
  async () => {
    const f = fixture()
    const started = ready(join(f.root, "ready"))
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
    )
    try {
      expect(await result).toBeInstanceOf(Error)
      for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
        expect(alive(pid)).toBe(false)
    } finally {
      await result
      f.cleanup()
    }
  },
  10_000,
)

toolingTest("owned command retires a background descendant after its leader succeeds", async () => {
  const f = fixture()
  try {
    await runOwned(
      [
        "bash",
        "-c",
        'sleep 60 & printf "%s %s" "$$" "$!" > "$PROBE/pids"; ps -o pgid= -p $$ | tr -d " " > "$PROBE/group"',
      ],
      { cwd: repo, env: f.env },
    )
    for (const pid of readFileSync(join(f.root, "pids"), "utf8").split(" ").map(Number))
      expect(alive(pid)).toBe(false)
  } finally {
    f.cleanup()
  }
})

function makeRawTarHeader(
  name: string,
  sizeText: string,
  typeflag: string,
  mode = "0000644",
): Buffer {
  const header = Buffer.alloc(512)
  Buffer.from(name, "utf8").copy(header, 0)
  Buffer.from(`${mode}\0`, "ascii").copy(header, 100)
  Buffer.from("0000000\0", "ascii").copy(header, 108)
  Buffer.from("0000000\0", "ascii").copy(header, 116)
  Buffer.from(`${sizeText}\0`, "ascii").copy(header, 124)
  Buffer.from("00000000000\0", "ascii").copy(header, 136)
  header.fill(0x20, 148, 156)
  header.write(typeflag, 156, 1, "ascii")
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i] ?? 0
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
  return header
}

function makeFakeSysrootTarGz(target: WasiTarget = "wasm32-wasip1"): Buffer {
  const entries = wasiSysrootOutputs(target)
    .map((rel) => ({
      path: `sysroot/${rel}`,
      bytes: Buffer.from(`fake-${rel}`),
      mode: 0o644,
    }))
    .concat({
      path: `sysroot/share/${target}/sysroot-outputs.txt`,
      bytes: Buffer.from(`${wasiSysrootOutputs(target).join("\n")}\n`),
      mode: 0o644,
    })
  return createDeterministicTarGz(entries)
}

toolingTest(
  "the installer installs the requested target's sysroot and checks its contract",
  async () => {
    const f = fixture()
    try {
      const waffleDir = join(f.root, "waffle-threads")
      mkdirSync(join(waffleDir, "scripts"), { recursive: true })
      const threads = makeFakeSysrootTarGz("wasm32-wasip1-threads")
      const threadsSha = createHash("sha256").update(threads).digest("hex")
      writeFileSync(
        join(waffleDir, "scripts/wasi-libc.json"),
        pinWithSysrootSha(threadsSha, "wasm32-wasip1-threads"),
      )
      const archivePath = join(f.root, "threads.tar.gz")
      writeFileSync(archivePath, threads)
      const env = {
        ...process.env,
        WASI_SDK_PATH: join(f.root, "sdk"),
        WAFFLE_WASI_LIBC_ARCHIVE: archivePath,
      }
      const output = join(f.root, "threads-sysroot")
      await installWasiLibcSysroot(waffleDir, output, env, { target: "wasm32-wasip1-threads" })
      expect(hasSysrootOutputs(output, "wasm32-wasip1-threads")).toBe(true)
      expect(hasSysrootOutputs(output)).toBe(false)

      // The threads archive's SHA-256 does not authorize it as the default target's sysroot.
      await expect(installWasiLibcSysroot(waffleDir, join(f.root, "wrong"), env)).rejects.toThrow(
        "Waffle sysroot SHA-256 mismatch",
      )
      expect(existsSync(join(f.root, "wrong"))).toBe(false)

      // A default-target archive pinned under the threads asset fails the threads output contract.
      const single = makeFakeSysrootTarGz()
      writeFileSync(
        join(waffleDir, "scripts/wasi-libc.json"),
        pinWithSysrootSha(
          createHash("sha256").update(single).digest("hex"),
          "wasm32-wasip1-threads",
        ),
      )
      writeFileSync(archivePath, single)
      await expect(
        installWasiLibcSysroot(waffleDir, join(f.root, "mislabelled"), env, {
          target: "wasm32-wasip1-threads",
        }),
      ).rejects.toThrow("Missing producer output contract: share/wasm32-wasip1-threads")
      expect(existsSync(join(f.root, "mislabelled"))).toBe(false)
    } finally {
      f.cleanup()
    }
  },
)

test("the pin names both sysroots of one tag", () => {
  expect(Object.keys(pin.sysroots).toSorted()).toEqual(["wasm32-wasip1", "wasm32-wasip1-threads"])
  for (const [target, sysroot] of Object.entries(pin.sysroots)) {
    expect(sysroot.target as string).toBe(target)
    expect(sysroot.asset).toBe(`waffle-sysroot-${pin.tag}-${target}.tar.gz`)
    expect(sysroot.url).toBe(
      `https://github.com/${pin.repository}/releases/download/${pin.tag}/${sysroot.asset}`,
    )
  }
  const raw = JSON.parse(pinText) as Record<string, unknown>
  const sysroots = raw.sysroots as Record<string, unknown>
  const single = { "wasm32-wasip1": sysroots["wasm32-wasip1"] }
  expect(() => parseWasiLibcPin(JSON.stringify({ ...raw, sysroots: single }))).toThrow(
    "sysroots must name exactly wasm32-wasip1, wasm32-wasip1-threads",
  )
  const legacy = { ...raw, sysrootAsset: "a.tar.gz", sysrootSha256: "0".repeat(64) }
  delete (legacy as Record<string, unknown>).sysroots
  expect(() => parseWasiLibcPin(JSON.stringify(legacy))).toThrow("sysroots must be an object")
})

toolingTest(
  "installWasiLibcSysroot does not replace an empty destination created during download",
  async () => {
    const f = fixture()
    try {
      const waffleDir = join(f.root, "waffle")
      mkdirSync(join(waffleDir, "scripts"), { recursive: true })
      const tarball = makeFakeSysrootTarGz()
      const sha = createHash("sha256").update(tarball).digest("hex")
      writeFileSync(join(waffleDir, "scripts/wasi-libc.json"), pinWithSysrootSha(sha))
      const assetApiUrl =
        "https://api.github.com/repos/waffle-computer/wasi-libc/releases/assets/99"
      for (const mode of ["public", "ci"] as const) {
        const destination = join(f.root, `race-output-${mode}`)
        await expect(
          installWasiLibcSysroot(
            waffleDir,
            destination,
            {
              ...process.env,
              WASI_SDK_PATH: join(f.root, "sdk"),
              CI_RELEASE_CACHE: "",
              GITHUB_ACTIONS: mode === "ci" ? "true" : undefined,
              GITHUB_TOKEN: mode === "ci" ? "fixture-token" : undefined,
            },
            {
              fetch: async (input) => {
                if (input.includes("/releases/tags/")) {
                  return Response.json({
                    assets: [{ name: pin.sysroots["wasm32-wasip1"].asset, url: assetApiUrl }],
                  })
                }
                // Simulate another actor creating an empty directory at destination during asset download.
                mkdirSync(destination)
                return new Response(new Uint8Array(tarball), { status: 200 })
              },
            },
          ),
        ).rejects.toThrow(/already exists/)
        expect(existsSync(destination)).toBe(true)
        expect(statSync(destination).isDirectory()).toBe(true)
        expect(readdirSync(destination)).toEqual([])
        expect(readdirSync(f.root).filter((entry) => entry.includes("install-stage"))).toEqual([])
      }

      // Unavailable atomic renameat2(RENAME_NOREPLACE) (ENOSYS or EXDEV) on a normal filesystem
      // must fail closed without falling back to plain rename/copy or leaving staging behind.
      const archivePath = join(f.root, "fs-check.tar.gz")
      writeFileSync(archivePath, tarball)
      for (const [code, message] of [
        ["ENOSYS", "Function not implemented"],
        ["EXDEV", "Invalid cross-device link"],
      ] as const) {
        const stubBin = join(f.root, `stub-bin-${code}`)
        mkdirSync(stubBin, { recursive: true })
        writeFileSync(
          join(stubBin, "python3"),
          `#!/usr/bin/env bash\nprintf '%s: %s\\n' ${JSON.stringify(code)} ${JSON.stringify(message)} >&2\nexit 1\n`,
          { mode: 0o755 },
        )
        const failOut = join(f.root, `fail-output-${code}`)
        await expect(
          installWasiLibcSysroot(waffleDir, failOut, {
            ...process.env,
            PATH: `${stubBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            WASI_SDK_PATH: join(f.root, "sdk"),
            WAFFLE_WASI_LIBC_ARCHIVE: archivePath,
          }),
        ).rejects.toThrow(new RegExp(`Atomic renameat2\\(RENAME_NOREPLACE\\) failed.*${code}`))
        expect(existsSync(failOut)).toBe(false)
        expect(readdirSync(f.root).filter((entry) => entry.includes("install-stage"))).toEqual([])
      }
    } finally {
      f.cleanup()
    }
  },
)

test("strict tar reader enforces complete framing, octal sizes, PAX consumption, and directory constraints", async () => {
  const validDir = makeRawTarHeader("sysroot/", "00000000000", "5", "0000755")
  const validFileHeader = makeRawTarHeader("sysroot/a.txt", "00000000005", "0")
  const validPayload = Buffer.alloc(512)
  validPayload.write("hello", 0, "utf8")
  const tenKibZeroTail = Buffer.alloc(512 * 9)

  // GNU/Python-tar-shaped archive with directory record and 9 zero tail blocks parses cleanly.
  const gnuTar = gzipSync(Buffer.concat([validDir, validFileHeader, validPayload, tenKibZeroTail]))
  const parsed = readDeterministicTarGzEntries(gnuTar, "gnu-compat")
  expect(parsed.directories.has("sysroot")).toBe(true)
  expect(parsed.files.get("sysroot/a.txt")?.toString("utf8")).toBe("hello")

  // Missing end-of-archive zero blocks.
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validFileHeader, validPayload])),
      "no-eof",
    ),
  ).toThrow(/missing end-of-archive zero blocks/)

  // Only one zero block instead of two.
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validFileHeader, validPayload, Buffer.alloc(512)])),
      "one-eof",
    ),
  ).toThrow(/incomplete end-of-archive zero blocks/)

  // Non-zero trailing garbage after the two zero blocks.
  const badTail = Buffer.alloc(1536)
  badTail[1024] = 0x41
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validFileHeader, validPayload, badTail])),
      "bad-tail",
    ),
  ).toThrow(/non-zero trailing data/)

  // Truncated non-512-aligned padding.
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validFileHeader, Buffer.from("hello"), Buffer.alloc(1024)])),
      "unpadded",
    ),
  ).toThrow(/invalid tar stream length/)

  // Invalid non-octal size field ("12xyz" would parse as 10 under parseInt without regex).
  const badSizeHeader = makeRawTarHeader("sysroot/bad.txt", "00000012xyz", "0")
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([badSizeHeader, Buffer.alloc(1536)])),
      "bad-size",
    ),
  ).toThrow(/invalid tar entry size/)

  // Octal digits followed by NUL and non-padding bytes inside the 12-byte size field.
  const nulGarbageSizeHeader = makeRawTarHeader("sysroot/bad2.txt", "00005\0bad!!", "0")
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([nulGarbageSizeHeader, Buffer.alloc(1536)])),
      "nul-garbage-size",
    ),
  ).toThrow(/invalid tar entry size/)

  // Unconsumed PAX header before end-of-archive blocks (both path-carrying and mtime-only).
  for (const [tag, record] of [
    ["dangling-pax-path", "18 path=sysroot/x\n"],
    ["dangling-pax-mtime", "15 mtime=12345\n"],
  ] as const) {
    const paxBytes = Buffer.from(record, "utf8")
    const paxHeader = makeRawTarHeader(
      "PaxHeader/x",
      paxBytes.length.toString(8).padStart(11, "0"),
      "x",
    )
    const paxBlock = Buffer.alloc(512)
    paxBytes.copy(paxBlock)
    expect(() =>
      readDeterministicTarGzEntries(
        gzipSync(Buffer.concat([paxHeader, paxBlock, Buffer.alloc(1024)])),
        tag,
      ),
    ).toThrow(/unconsumed PAX metadata/)
  }

  // Consecutive mtime-only PAX headers without an intervening entry are rejected.
  const mtimePaxBytes = Buffer.from("15 mtime=12345\n", "utf8")
  const mtimePaxHeader = makeRawTarHeader(
    "PaxHeader/m",
    mtimePaxBytes.length.toString(8).padStart(11, "0"),
    "x",
  )
  const mtimePaxBlock = Buffer.alloc(512)
  mtimePaxBytes.copy(mtimePaxBlock)
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(
        Buffer.concat([
          mtimePaxHeader,
          mtimePaxBlock,
          mtimePaxHeader,
          mtimePaxBlock,
          validFileHeader,
          validPayload,
          Buffer.alloc(1024),
        ]),
      ),
      "consecutive-pax-mtime",
    ),
  ).toThrow(/duplicate unconsumed PAX metadata/)

  // Duplicate directory entry.
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validDir, validDir, Buffer.alloc(1024)])),
      "dup-dir",
    ),
  ).toThrow(/duplicate tar entry sysroot/)

  // Directory colliding with a regular file of the same path.
  const collideFile = makeRawTarHeader("sysroot", "00000000005", "0")
  expect(() =>
    readDeterministicTarGzEntries(
      gzipSync(Buffer.concat([validDir, collideFile, validPayload, Buffer.alloc(1024)])),
      "dir-file-collision",
    ),
  ).toThrow(/duplicate tar entry sysroot/)

  // Directory outside sysroot/ is rejected by installWasiLibcSysroot.
  const f = fixture()
  try {
    const waffleDir = join(f.root, "waffle-outside-dir")
    mkdirSync(join(waffleDir, "scripts"), { recursive: true })
    const outsideDir = makeRawTarHeader("outside/", "00000000000", "5", "0000755")
    const badTar = gzipSync(
      Buffer.concat([outsideDir, validFileHeader, validPayload, Buffer.alloc(1024)]),
    )
    const badArchivePath = join(f.root, "outside-dir.tar.gz")
    writeFileSync(badArchivePath, badTar)
    writeFileSync(
      join(waffleDir, "scripts/wasi-libc.json"),
      pinWithSysrootSha(createHash("sha256").update(badTar).digest("hex")),
    )
    await expect(
      installWasiLibcSysroot(waffleDir, join(f.root, "out-bad-dir"), {
        ...process.env,
        WASI_SDK_PATH: join(f.root, "sdk"),
        WAFFLE_WASI_LIBC_ARCHIVE: badArchivePath,
      }),
    ).rejects.toThrow(/unexpected directory outside sysroot\//)
  } finally {
    f.cleanup()
  }
})
