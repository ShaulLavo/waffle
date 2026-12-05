import { FixtureProtocolHost, type ReplyFault } from "./gpu-fixture-host.js";
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildGpuFixture,
  GPU_FIXTURE_WASM,
  verifiedGpuFixture,
  verifiedGpuSceneFixture,
  GPU_SCENE_FIXTURE_WASM,
} from "../tooling/build-gpu-fixture.ts";
import { gpuStream } from "../browser/gpu/generated/tables.ts";
import { encodeGpuCommand } from "../tooling/gpu-stream-layout.ts";
import expected from "./fixtures/gpu/expected.json";
import { SubprocessBudget } from "./owned-subprocess.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const packageRoot = resolve(import.meta.dir, "..");
const scratchRoot = process.env.GPU_SCRATCH_ROOT ?? tmpdir();
const fixtureDirectory = process.env.GPU_FIXTURE_DIR;
const sdk = process.env.WASI_SDK_PATH;
const compiled = Boolean(fixtureDirectory || sdk);
let scratch: string;
let artifactDirectory: string;
let wasm: Uint8Array<ArrayBuffer>;
const builder = join(packageRoot, "tooling/build-gpu-fixture.ts");
// Every subprocess runs through one file budget. Each test or hook takes a child share, and its
// Bun cap is that share plus 15–20 s for in-process work. In the Core job, without an SDK, only the
// vector, no-SDK, failure and interrupt cases spawn: 75 + 60 + 60 + 60 s at most.
const budget = new SubprocessBudget("gpu-fixture.test.ts", 300_000);

beforeAll(async () => {
  scratch = mkdtempSync(join(scratchRoot, "gpu-fixture-"));
  artifactDirectory = fixtureDirectory ?? join(scratch, "artifact");
  // One deadline covers the version probe, both formatter launches and every compile.
  const build = budget.child("fixture build", 150_000);
  if (!fixtureDirectory && sdk)
    await build.operation(150_000, (signal) => buildGpuFixture(artifactDirectory, signal));
  if (compiled) wasm = verifiedGpuFixture(artifactDirectory);
}, 170_000);
// Waits only for already-bounded commands; a group that did not retire keeps the scratch.
afterAll(() => budget.removeScratch(scratch), 30_000);

async function runVectors(run: SubprocessBudget, executable: string): Promise<string> {
  const result = await run.run([executable], { limitMs: 20_000 });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}
function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object");
  return Object.fromEntries(Object.entries(value));
}
const handle = (id: number) => ({ id, generation: 1 });

function renderCommands(
  base = 8,
  load = 2,
  clear = { r: 0, g: 0, b: 0, a: 1 },
  draw = true,
): Uint8Array {
  const begin = encodeGpuCommand(gpuStream, "command_encoder.begin_render_pass", {
    result: handle(base + 3),
    descriptor: {
      next_in_chain: [],
      label: "",
      color_attachments: [
        {
          next_in_chain: [],
          view: handle(base + 1),
          depth_slice: 0xffffffff,
          resolve_target: null,
          load_op: load,
          store_op: 1,
          clear_value: clear,
        },
      ],
      depth_stencil_attachment: null,
      occlusion_query_set: null,
      timestamp_writes: null,
    },
  });
  const records = [begin];
  if (draw)
    records.push(
      encodeGpuCommand(gpuStream, "render_pass_encoder.set_pipeline", { pipeline: handle(7) }),
      encodeGpuCommand(gpuStream, "render_pass_encoder.draw", {
        vertex_count: 3,
        instance_count: 1,
        first_vertex: 0,
        first_instance: 0,
      }),
    );
  records.push(
    encodeGpuCommand(gpuStream, "render_pass_encoder.end", {}),
    encodeGpuCommand(gpuStream, "command_encoder.finish", {
      result: handle(base + 4),
      descriptor: null,
    }),
  );
  return Buffer.concat(records);
}

test("the actual C encoders match ten independent vectors and the nested render layout", async () => {
  const executable = join(scratch, "vectors");
  const run = budget.child("C vectors", 75_000);
  const compiled = await run.run(
    [
      "cc",
      "-std=c11",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-DGPU_FIXTURE_VECTORS_ONLY",
      join(import.meta.dir, "fixtures/gpu/triangle.c"),
      "-o",
      executable,
    ],
    { cwd: scratch, limitMs: 45_000 },
  );
  expect(compiled.stderr).toBe("");
  expect(compiled.exitCode).toBe(0);
  const vectors = new Map(
    (await runVectors(run, executable))
      .trim()
      .split("\n")
      .map((line) => {
        const [key, value] = line.split(" ");
        if (!key || !value) throw new Error("Invalid C vector output");
        return [key, value];
      }),
  );
  for (const vector of expected.vectors)
    expect(vectors.get(vector.command)).toBe(vector.hex.replaceAll(" ", ""));
  expect(vectors.get("configure")).toBe(
    hex(
      encodeGpuCommand(gpuStream, "surface.configure", {
        receiver: handle(4),
        config: {
          next_in_chain: [],
          device: handle(3),
          format: 27,
          usage: 16n,
          width: 64,
          height: 48,
          view_formats: [],
          alpha_mode: 1,
          present_mode: 1,
        },
      }),
    ),
  );
  // The encode envelope's count is followed by unaligned byte data, not a C struct.
  const nested = renderCommands();
  const envelope = Buffer.alloc((20 + nested.length + 7) & ~7);
  envelope.writeUInt16LE(0x1001, 0);
  envelope.writeUInt32LE(envelope.length, 4);
  envelope.writeUInt32LE(10, 8);
  envelope.writeUInt32LE(1, 12);
  envelope.writeUInt32LE(nested.length, 16);
  envelope.set(nested, 20);
  expect(vectors.get("encode")).toBe(hex(envelope));
  expect(vectors.get("release")).toBe("001000001800000008000000200000000100000000000000");
  const goldenPipeline = expected.vectors.find(
    (entry) => entry.command === "device.create_render_pipeline",
  );
  if (!goldenPipeline) throw new Error("Missing pipeline golden");
  const descriptor = record(record(goldenPipeline.input).descriptor);
  expect(vectors.get("pipeline")).toBe(
    hex(
      encodeGpuCommand(gpuStream, "device.create_render_pipeline", {
        ...goldenPipeline.input,
        descriptor: {
          ...descriptor,
          fragment: {
            next_in_chain: [],
            module: handle(6),
            entry_point: null,
            constants: [],
            targets: [{ next_in_chain: [], format: 27, blend: null, write_mask: 15n }],
          },
        },
      }),
    ),
  );
  expect(vectors.get("view")).toBe(
    hex(
      encodeGpuCommand(gpuStream, "texture.create_view", {
        result: handle(9),
        receiver: handle(8),
        descriptor: null,
      }),
    ),
  );
  expect(vectors.get("submit")).toBe(
    hex(
      encodeGpuCommand(gpuStream, "queue.submit", {
        receiver: handle(5),
        commands: [handle(12)],
      }),
    ),
  );
}, 90_000);

test("an explicit pinned SDK is required, with no ambient compiler fallback", async () => {
  const result = await budget
    .child("no SDK", 60_000)
    .run([process.execPath, builder, join(scratch, "no-sdk")], {
      env: { ...process.env, WASI_SDK_PATH: "" },
      limitMs: 60_000,
    });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("WASI_SDK_PATH must be an absolute path");
  expect(readdirSync(scratch)).not.toContain("no-sdk");
}, 75_000);

test("a compiler failure removes scratch and never replaces an earlier artifact", async () => {
  const failed = join(scratch, "failed");
  const fakeSdk = join(scratch, "failing-sdk");
  mkdirSync(join(fakeSdk, "bin"), { recursive: true });
  writeFileSync(join(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  const clang = join(fakeSdk, "bin/clang");
  writeFileSync(
    clang,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "clang version 23.1.0-wasi-sdk failure-test"; exit 0; fi\necho "intentional compile failure" >&2\nexit 42\n',
  );
  chmodSync(clang, 0o755);
  mkdirSync(failed);
  writeFileSync(join(failed, GPU_FIXTURE_WASM), "earlier artifact");
  const run = budget.child("compiler failure", 60_000);
  const child = await run.run([process.execPath, builder, failed], {
    env: { ...process.env, WASI_SDK_PATH: fakeSdk },
    limitMs: 60_000,
  });
  expect(child.exitCode).not.toBe(0);
  expect(child.stderr).toContain("intentional compile failure");
  await removeStaging(run, failed);
  expect(readdirSync(failed)).toEqual([GPU_FIXTURE_WASM]);
  expect(readFileSync(join(failed, GPU_FIXTURE_WASM), "utf8")).toBe("earlier artifact");
}, 75_000);

/**
 * A nested builder leaves its staging to the owner of its group. This test holds that owner's
 * handle, so it removes the staging once the builder's result has settled.
 */
async function removeStaging(run: SubprocessBudget, directory: string): Promise<void> {
  for (const name of readdirSync(directory).filter((entry) => entry.startsWith(".gpu-build-")))
    await run.removeScratch(join(directory, name));
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

/**
 * The PID the fake compiler records, or undefined once the builder has exited without one. The
 * budget's `exited` also ends the wait when the builder outlives its cleanup.
 */
async function compilerPid(path: string, exited: Promise<number>): Promise<number | undefined> {
  let done = false;
  const stop = () => (done = true);
  void exited.then(stop, stop);
  while (!done) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (text.endsWith("\n")) return Number(text.trim());
    await Bun.sleep(20);
  }
  return undefined;
}

test("an interrupted compiler retires its process group before removing scratch", async () => {
  const directory = join(scratch, "interrupted");
  const fakeSdk = join(scratch, "interrupted-sdk");
  mkdirSync(join(fakeSdk, "bin"), { recursive: true });
  writeFileSync(join(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  const clang = join(fakeSdk, "bin/clang");
  const pidFile = join(scratch, "interrupt-compiler.pid");
  const signalFile = join(scratch, "interrupt-compiler.signal");
  // The fake compiler never exits by itself, so only the builder's SIGTERM can stop it.
  writeFileSync(
    clang,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "clang version 23.1.0-wasi-sdk interrupt-test"; exit 0; fi\ntrap \'echo TERM > "$GPU_FIXTURE_INTERRUPT_SIGNAL"; exit 143\' TERM\necho "$$" > "$GPU_FIXTURE_INTERRUPT_PID"\nwhile :; do sleep 1 & wait $!; done\n',
  );
  chmodSync(clang, 0o755);
  // The builder's deadline bounds the readiness wait too: if the compiler stalls before writing
  // its PID, the deadline stops the builder and retires the compiler, which shares its group.
  const run = budget.child("interrupted builder", 60_000);
  const child = run.start([process.execPath, builder, directory], {
    env: {
      ...process.env,
      WASI_SDK_PATH: fakeSdk,
      GPU_FIXTURE_INTERRUPT_PID: pidFile,
      GPU_FIXTURE_INTERRUPT_SIGNAL: signalFile,
    },
    limitMs: 50_000,
  });
  const pid = await compilerPid(pidFile, child.exited);
  if (pid === undefined)
    throw new Error(`builder exited with ${await child.exited} before its compiler started`);
  process.kill(child.pid, "SIGTERM");
  expect(await child.exited).not.toBe(0);
  // At the builder's own exit, before the owner retires anything it left behind.
  expect(gone(pid)).toBe(true);
  const result = await child.result;
  expect(result.timedOut).toBe(false);
  expect(readFileSync(signalFile, "utf8")).toBe("TERM\n");
  await removeStaging(run, directory);
  expect(readdirSync(directory)).toEqual([]);
}, 75_000);

test("a nested builder leaves staging to its owner while a linker without its token lives", async () => {
  const directory = join(scratch, "unconfirmed");
  const fakeSdk = join(scratch, "unconfirmed-sdk");
  mkdirSync(join(fakeSdk, "bin"), { recursive: true });
  writeFileSync(join(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  const pidFile = join(scratch, "unconfirmed-linker.pid");
  // The driver dies on SIGTERM. Its linker stand-in stays in the builder's group with a cleared
  // environment, so no token names it to the nested owner, only the group to the outer one.
  writeFileSync(
    join(fakeSdk, "bin/clang"),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "clang version 23.1.0-wasi-sdk unconfirmed-test"; exit 0; fi\nenv -i "$(command -v sleep)" 2999 & echo "$!" > "$GPU_FIXTURE_LINKER_PID"\nwait\n',
  );
  chmodSync(join(fakeSdk, "bin/clang"), 0o755);
  const run = budget.child("unconfirmed builder", 60_000);
  const child = run.start([process.execPath, builder, directory], {
    env: { ...process.env, WASI_SDK_PATH: fakeSdk, GPU_FIXTURE_LINKER_PID: pidFile },
    limitMs: 50_000,
  });
  const linker = await compilerPid(pidFile, child.exited);
  if (linker === undefined)
    throw new Error(`builder exited with ${await child.exited} before linking`);
  process.kill(child.pid, "SIGTERM");
  expect(await child.exited).not.toBe(0);
  // The builder's own cleanup ran while its linker was alive, so it kept the staging.
  expect(readdirSync(directory).filter((name) => name.startsWith(".gpu-build-"))).toHaveLength(1);
  expect((await child.result).timedOut).toBe(false);
  // The owner retired the group, so only now is the staging safe to remove.
  expect(gone(linker)).toBe(true);
  await removeStaging(run, directory);
  expect(readdirSync(directory)).toEqual([]);
}, 75_000);

describe.skipIf(!compiled)("compiled Preview 1 C fixture", () => {
  test("has exactly the real custom imports and the expected WASI command imports", () => {
    const module = new WebAssembly.Module(wasm);
    for (const section of [
      ".debug_info",
      ".debug_line",
      ".debug_str",
      ".debug_abbrev",
      ".debug_ranges",
    ])
      expect(WebAssembly.Module.customSections(module, section)).toEqual([]);
    const imports = WebAssembly.Module.imports(module).map(
      (entry) => `${entry.module}.${entry.name}`,
    );
    imports.sort();
    expect(imports).toEqual([
      "runtime_gpu.append",
      "runtime_gpu.close",
      "runtime_gpu.completions",
      "runtime_gpu.open",
      "runtime_gpu.payload",
      "runtime_window.surface_info",
      "runtime_window.surfaces",
      "wasi_snapshot_preview1.args_get",
      "wasi_snapshot_preview1.args_sizes_get",
      "wasi_snapshot_preview1.clock_time_get",
      "wasi_snapshot_preview1.fd_close",
      "wasi_snapshot_preview1.fd_fdstat_get",
      "wasi_snapshot_preview1.fd_read",
      "wasi_snapshot_preview1.fd_seek",
      "wasi_snapshot_preview1.fd_write",
      "wasi_snapshot_preview1.proc_exit",
    ]);
  });
  test("cache verification needs no SDK and rejects corrupt artifacts", async () => {
    const copy = join(scratch, "corrupt");
    mkdirSync(copy);
    for (const file of [GPU_FIXTURE_WASM, "triangle.inputs.json"])
      cpSync(join(artifactDirectory, file), join(copy, file));
    expect(verifiedGpuFixture(copy)).toEqual(wasm);
    writeFileSync(join(copy, GPU_FIXTURE_WASM), wasm.subarray(0, 16));
    expect(() => verifiedGpuFixture(copy)).toThrow("artifact changed");
    const result = await budget
      .child("cache verification", 60_000)
      .run([process.execPath, builder, artifactDirectory, "--verify"], {
        env: { ...process.env, WASI_SDK_PATH: "" },
        limitMs: 60_000,
      });
    expect(result.exitCode).toBe(0);
  }, 75_000);
  test("a corrupt scene fails the complete producer verification even when triangle is intact", async () => {
    const copy = join(scratch, "corrupt-scene");
    cpSync(artifactDirectory, copy, { recursive: true });
    expect(verifiedGpuSceneFixture(copy).length).toBeGreaterThan(0);
    writeFileSync(join(copy, GPU_SCENE_FIXTURE_WASM), "corrupt scene");
    expect(verifiedGpuFixture(copy)).toEqual(wasm);
    expect(() => verifiedGpuSceneFixture(copy)).toThrow("artifact changed");
    const checked = await budget
      .child("corrupt scene", 60_000)
      .run([process.execPath, builder, copy, "--verify"], {
        env: { ...process.env, WASI_SDK_PATH: "" },
        limitMs: 60_000,
      });
    expect(checked.exitCode).not.toBe(0);
    expect(checked.stderr).toContain("artifact changed");
  }, 75_000);
  test("a second-command compiler failure preserves both previously published artifacts", async () => {
    const copy = join(scratch, "second-command-failure");
    cpSync(artifactDirectory, copy, { recursive: true });
    const before = readdirSync(copy).map((name) => [name, readFileSync(join(copy, name))] as const);
    const fakeSdk = join(scratch, "second-command-sdk");
    mkdirSync(join(fakeSdk, "bin"), { recursive: true });
    writeFileSync(join(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
    const clang = join(fakeSdk, "bin/clang");
    writeFileSync(
      clang,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "clang version 23.1.0-wasi-sdk producer-test"; exit 0; fi\nfor arg do case "$arg" in */scene.c) echo "intentional scene compile failure" >&2; exit 42;; esac; destination="$arg"; done\ncp "$GPU_FIXTURE_FIRST_COMMAND" "$destination"\n',
    );
    chmodSync(clang, 0o755);
    const run = budget.child("second command", 60_000);
    const failed = await run.run([process.execPath, builder, copy], {
      env: {
        ...process.env,
        WASI_SDK_PATH: fakeSdk,
        GPU_FIXTURE_FIRST_COMMAND: join(artifactDirectory, GPU_FIXTURE_WASM),
      },
      limitMs: 60_000,
    });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain("intentional scene compile failure");
    await removeStaging(run, copy);
    expect(readdirSync(copy)).toEqual(before.map(([name]) => name));
    for (const [name, bytes] of before) expect(readFileSync(join(copy, name))).toEqual(bytes);
  }, 75_000);
  // Hang cap only: rehashing every input twice per input is CPU-bound and starves on a loaded host.
  test("all compiler, schema, golden and generated layout inputs invalidate the cache", () => {
    const sourceRoot = join(scratch, "source");
    const metadata = record(
      JSON.parse(readFileSync(join(artifactDirectory, "triangle.inputs.json"), "utf8")),
    );
    const inputs = record(metadata.contract).inputs;
    if (!Array.isArray(inputs)) throw new Error("Expected fixture input list");
    const paths = Array.from(inputs, (input) => {
      const path = record(input).path;
      if (typeof path !== "string") throw new Error("Expected fixture input path");
      return path;
    });
    for (const path of paths) {
      mkdirSync(dirname(join(sourceRoot, path)), { recursive: true });
      cpSync(join(packageRoot, path), join(sourceRoot, path));
    }
    expect(verifiedGpuFixture(artifactDirectory, sourceRoot)).toEqual(wasm);
    expect(verifiedGpuSceneFixture(artifactDirectory, sourceRoot).length).toBeGreaterThan(0);
    for (const path of paths) {
      const original = readFileSync(join(sourceRoot, path));
      writeFileSync(join(sourceRoot, path), "stale fixture input");
      expect(() => verifiedGpuFixture(artifactDirectory, sourceRoot)).toThrow("inputs changed");
      expect(() => verifiedGpuSceneFixture(artifactDirectory, sourceRoot)).toThrow(
        "inputs changed",
      );
      writeFileSync(join(sourceRoot, path), original);
    }
    expect(paths).toContain("browser/gpu/upstream/webgpu.yml");
    expect(paths).toContain("tests/fixtures/gpu/waffle_gpu_stream.h");
    expect(paths).toContain("tooling/gpu-stream.ts");
    expect(paths).toContain("tests/fixtures/gpu/gpu_encode.h");
  }, 60_000);
});

describe.skipIf(!compiled)("compiled C completion handling, not GPU acceptance", () => {
  test("uses real imports, supplied dimensions, monotonic tokens, split barriers and fd 0 reads", () => {
    const host = new FixtureProtocolHost(wasm, ["green", "--split", "--pause-acquired"]);
    expect(host.run()).toBe(0);
    expect(host.errors.join("")).toBe("");
    expect(host.output.join("")).toContain("GPU_FRAME colour=green frame=1 validation=none");
    expect(host.output.join("")).toContain("GPU_WAIT_STDIN stage=acquired");
    expect(host.output.join("")).toContain("GPU_WAIT_STDIN stage=frame");
    expect(host.reads).toEqual([0, 0]);
    expect(host.timeouts.filter((timeout) => timeout === -1n).length).toBe(11);
    expect(host.timeouts.at(-1)).toBe(0n);
    expect(host.closes).toBe(2);
    const opcodes = host.commands.map((bytes) => new DataView(bytes.buffer).getUint16(0, true));
    expect(opcodes.filter((opcode) => opcode === 20).length).toBe(6);
    const tokens = host.commands
      .filter((bytes) => [1, 2, 5, 6, 20].includes(new DataView(bytes.buffer).getUint16(0, true)))
      .map((bytes) => {
        const view = new DataView(bytes.buffer);
        return view.getUint32([6, 20].includes(bytes[0] ?? 0) ? 8 : 16, true);
      });
    expect(tokens).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  test.each([
    "adapter",
    "scope",
    "present",
    "token",
    "framing",
    "exception",
  ] satisfies ReplyFault[])(
    "rejects %s failure rather than printing a successful frame marker",
    (fault) => {
      const host = new FixtureProtocolHost(wasm, ["red"], fault);
      expect(host.run()).toBe(1);
      expect(host.errors.join("")).toContain("GPU_FAIL");
      expect(host.output.join("")).not.toContain("GPU_FRAME");
      expect(host.closed).toBe(true);
      expect(host.closes).toBe(1);
    },
  );
  test("second-colour and RGBA8 options change the guest's emitted commands", () => {
    const red = new FixtureProtocolHost(wasm, ["red"]);
    const blue = new FixtureProtocolHost(wasm, ["blue", "--rgba8"]);
    expect(red.run()).toBe(0);
    expect(blue.run()).toBe(0);
    const shader = blue.commands.find((bytes) => bytes[0] === 8);
    expect(new TextDecoder().decode(shader)).toContain("vec4f(0.0,0.0,1.0,1.0)");
    const config = blue.commands.find((bytes) => bytes[0] === 4);
    if (!config) throw new Error("Missing surface configuration");
    expect(new DataView(config.buffer).getUint32(28, true)).toBe(22);
    expect(blue.output.join("")).toContain("GPU_FRAME colour=blue");
    expect(red.commands).not.toEqual(blue.commands);
  });
});

function opcode(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(0, true);
}
function nestedRecords(host: FixtureProtocolHost): string[] {
  return host.commands
    .filter((bytes) => opcode(bytes) === 0x1001)
    .map((bytes) => {
      const length = new DataView(bytes.buffer).getUint32(16, true);
      return hex(bytes.subarray(20, 20 + length));
    });
}

describe.skipIf(!compiled)("bounded frame-mode wire controls, not native GPU acceptance", () => {
  test("repeated acquire clears through one handle, then loads and draws through the second", () => {
    const host = new FixtureProtocolHost(wasm, ["red", "--repeat-acquire"]);
    expect(host.run()).toBe(0);
    expect(host.output.join("")).toContain("GPU_REPEATED_ACQUIRE first=8 second=13");
    expect(host.output.join("")).toContain("GPU_FRAME colour=red frame=1 validation=none");
    expect(nestedRecords(host)).toEqual([
      hex(renderCommands(8, 2, { r: 0, g: 1, b: 0, a: 1 }, false)),
      hex(renderCommands(13, 1)),
    ]);
    expect(host.commands.filter((bytes) => opcode(bytes) === 6)).toHaveLength(1);
  });
  test("discard releases every second-frame alias before its stdin pixel checkpoint and fresh load", () => {
    const host = new FixtureProtocolHost(wasm, ["red", "--discard-after-first-frame"]);
    expect(host.run()).toBe(0);
    const output = host.output.join("");
    expect(output).toContain("GPU_DISCARDED frame=2 handles=32,37 validation=none");
    expect(output).toContain("GPU_WAIT_STDIN stage=discarded");
    expect(output).toContain("GPU_FRAME colour=transparent frame=3 validation=none");
    expect(host.readPresentCounts).toEqual([1, 2]);
    const config = host.commands.find((bytes) => opcode(bytes) === 4);
    if (!config) throw new Error("Missing discard surface configuration");
    expect(new DataView(config.buffer).getUint32(52, true)).toBe(2);
    expect(nestedRecords(host).slice(1)).toEqual([
      hex(renderCommands(32, 2, { r: 0, g: 1, b: 0, a: 1 }, false)),
      hex(renderCommands(40, 1, { r: 0, g: 0, b: 0, a: 0 }, false)),
    ]);
    const released = host.commands
      .filter((bytes) => opcode(bytes) === 0x1000)
      .map((bytes) => {
        const view = new DataView(bytes.buffer);
        return [view.getUint32(8, true), view.getUint32(12, true)];
      });
    expect(released).toEqual([
      [9, 33],
      [10, 34],
      [11, 35],
      [12, 36],
      [8, 32],
      [8, 37],
    ]);
  });
  test("expired-use mode requires an explicit validation result, then proves the connection still replies", () => {
    const host = new FixtureProtocolHost(wasm, ["red", "--expired-frame-use"], "none", true);
    expect(host.run()).toBe(0);
    expect(host.output.join("")).toContain(
      "GPU_EXPECTED_VALIDATION stage=expired-frame texture=8 type=2",
    );
    expect(host.output.join("")).toContain("GPU_STAGE after-expired-validation connection=ready");
    expect(host.errors.join("")).toBe("");
    const late = host.commands.filter((bytes) => opcode(bytes) === 10).at(-1);
    if (!late) throw new Error("Missing late view call");
    expect(new DataView(late.buffer).getUint32(16, true)).toBe(8);
    expect(nestedRecords(host).at(-1)).toBe(hex(renderCommands(48, 1, { r: 0, g: 0, b: 0, a: 0 })));
  });
  test.each(["none", "late-exception"] satisfies ReplyFault[])(
    "expired-use mode rejects %s instead of inventing a native validation result",
    (fault) => {
      const host = new FixtureProtocolHost(wasm, ["red", "--expired-frame-use"], fault);
      expect(host.run()).toBe(1);
      expect(host.output.join("")).not.toContain("GPU_EXPECTED_VALIDATION");
      expect(host.errors.join("")).toContain("GPU_FAIL");
    },
  );
  test("combined controls use distinct result IDs and validate the freshly presented third frame", () => {
    const host = new FixtureProtocolHost(
      wasm,
      ["red", "--repeat-acquire", "--discard-after-first-frame", "--expired-frame-use", "--split"],
      "none",
      true,
    );
    expect(host.run()).toBe(0);
    expect(host.output.join("")).toContain(
      "GPU_EXPECTED_VALIDATION stage=expired-frame texture=40 type=2",
    );
    expect(host.errors.join("")).toBe("");
    expect(host.readPresentCounts).toEqual([1, 2]);
  });
});
