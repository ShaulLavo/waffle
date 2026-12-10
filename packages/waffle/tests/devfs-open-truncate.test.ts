import { afterAll, beforeAll, expect, test } from "bun:test";
import wabt from "wabt";
import { ENOSPC, SUCCESS } from "../core/control/errno.js";
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_WRITE } from "../core/rights.js";
import { O_CREAT, O_TRUNC } from "../core/wasi/preview1-flags.js";
import { createRuntime, type Runtime } from "../runtime.js";

// A guest's O_TRUNC opens of devfs byte devices and its pread of /dev/zero, through the real
// runtime, the preview1 guest Worker and the kernel Worker. Linux truncates only a regular file:
// an O_TRUNC open of a device succeeds and leaves it alone, so the following write to /dev/full
// fails with ENOSPC. pread of /dev/zero fills the buffer with zeros, as read does.

const PROGRAM = "/bin/devfs-truncate";
const PREOPEN_ROOT = 3;
const LOOKUP_FOLLOW = 1;
const PREAD_RIGHTS = RIGHT_FD_READ | RIGHT_FD_SEEK;
const PREAD_OFFSET = 5;
const PREAD_BYTES = 8;
/** What a result byte or the pread buffer holds until the guest stores something there. */
const UNSET = 0xff;

/** Each open stores its errno and the errno of a three-byte write through it. */
const OPENS = [
  { path: "dev/null", oflags: O_TRUNC },
  { path: "dev/zero", oflags: O_TRUNC },
  { path: "dev/full", oflags: O_TRUNC },
  { path: "dev/urandom", oflags: O_TRUNC },
  { path: "dev/random", oflags: O_TRUNC },
  // A shell's `> /dev/full` opens with O_CREAT as well.
  { path: "dev/full", oflags: O_CREAT | O_TRUNC },
] as const;
/** The reopen check opens this device, then reopens it through `/dev/fd/N` with O_TRUNC. */
const REOPENED = "dev/full";
const FD_PREFIX = "dev/fd/";
const DIGIT_ZERO = "0".charCodeAt(0);

// Guest memory layout.
const FD_AT = 64;
const SECOND_FD_AT = 68;
const COUNT_AT = 72;
const IOV_AT = 80;
const PAYLOAD_AT = 96;
const FD_PATH_AT = 128;
const RESULTS_AT = 512;
const PATHS_AT = 1024;
const REOPEN_AT = RESULTS_AT + 2 * OPENS.length;
const PREAD_AT = REOPEN_AT + 2;
const RESULT_BYTES = PREAD_AT + 2 + PREAD_BYTES - RESULTS_AT;

function pathData(): { readonly data: string; readonly at: ReadonlyMap<string, number> } {
  const at = new Map<string, number>();
  let offset = PATHS_AT;
  let data = "";
  for (const path of new Set(OPENS.map((open) => open.path))) {
    at.set(path, offset);
    data += `(data (i32.const ${offset}) "${path}")\n  `;
    offset += path.length;
  }
  return { data, at };
}

/** `(call $open path oflags out)` for `path`, a string in the guest's data. */
function openCall(paths: ReadonlyMap<string, number>, path: string, oflags: number, out: number) {
  return `(call $open (i32.const ${paths.get(path)}) (i32.const ${path.length}) (i32.const ${oflags}) (i32.const ${out}) (i32.const ${FD_AT}))`;
}

/**
 * `$open` opens a path for writing and stores its errno; it leaves the descriptor at `$fd`.
 * `$write` writes three bytes to a descriptor and stores the errno. `_start` runs every check,
 * then writes the result bytes to stdout.
 */
function guestWat(): string {
  const paths = pathData();
  const opens = OPENS.map(
    (open, index) => `${openCall(paths.at, open.path, open.oflags, RESULTS_AT + 2 * index)}
    (call $write_close (i32.const ${RESULTS_AT + 2 * index}) (i32.const ${FD_AT}))`,
  ).join("\n    ");
  return `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pread"
    (func $fd_pread (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const ${PAYLOAD_AT}) "abc")
  (data (i32.const ${FD_PATH_AT}) "${FD_PREFIX}")
  ${paths.data}
  (func $open (param $path i32) (param $len i32) (param $oflags i32) (param $out i32) (param $fd i32)
    (i32.store8 (local.get $out)
      (call $path_open (i32.const ${PREOPEN_ROOT}) (i32.const ${LOOKUP_FOLLOW})
        (local.get $path) (local.get $len) (local.get $oflags)
        (i64.const ${RIGHT_FD_WRITE}) (i64.const 0) (i32.const 0) (local.get $fd))))
  (func $write_close (param $out i32) (param $fd i32)
    (if (i32.load8_u (local.get $out)) (then (return)))
    (i32.store (i32.const ${IOV_AT}) (i32.const ${PAYLOAD_AT}))
    (i32.store (i32.const ${IOV_AT + 4}) (i32.const 3))
    (i32.store8 (i32.add (local.get $out) (i32.const 1))
      (call $fd_write (i32.load (local.get $fd)) (i32.const ${IOV_AT}) (i32.const 1)
        (i32.const ${COUNT_AT})))
    (drop (call $fd_close (i32.load (local.get $fd)))))
  (func $reopen (param $out i32)
    ${openCall(paths.at, REOPENED, 0, REOPEN_AT)}
    (if (i32.load8_u (local.get $out)) (then (return)))
    ;; /dev/fd/N for the single-digit descriptor just opened.
    (i32.store8 (i32.const ${FD_PATH_AT + FD_PREFIX.length})
      (i32.add (i32.const ${DIGIT_ZERO}) (i32.load (i32.const ${FD_AT}))))
    (call $open (i32.const ${FD_PATH_AT}) (i32.const ${FD_PREFIX.length + 1}) (i32.const ${O_TRUNC})
      (local.get $out) (i32.const ${SECOND_FD_AT}))
    (call $write_close (local.get $out) (i32.const ${SECOND_FD_AT}))
    (drop (call $fd_close (i32.load (i32.const ${FD_AT})))))
  (func $pread (param $out i32)
    (i32.store8 (local.get $out)
      (call $path_open (i32.const ${PREOPEN_ROOT}) (i32.const ${LOOKUP_FOLLOW})
        (i32.const ${paths.at.get("dev/zero")}) (i32.const ${"dev/zero".length}) (i32.const 0)
        (i64.const ${PREAD_RIGHTS}) (i64.const 0) (i32.const 0) (i32.const ${FD_AT})))
    (if (i32.load8_u (local.get $out)) (then (return)))
    (i32.store (i32.const ${IOV_AT}) (i32.add (local.get $out) (i32.const 2)))
    (i32.store (i32.const ${IOV_AT + 4}) (i32.const ${PREAD_BYTES}))
    (i32.store8 (local.get $out)
      (call $fd_pread (i32.load (i32.const ${FD_AT})) (i32.const ${IOV_AT}) (i32.const 1)
        (i64.const ${PREAD_OFFSET}) (i32.const ${COUNT_AT})))
    (i32.store8 (i32.add (local.get $out) (i32.const 1)) (i32.load (i32.const ${COUNT_AT})))
    (drop (call $fd_close (i32.load (i32.const ${FD_AT})))))
  (func (export "_start")
    (memory.fill (i32.const ${RESULTS_AT}) (i32.const ${UNSET}) (i32.const ${RESULT_BYTES}))
    ${opens}
    (call $reopen (i32.const ${REOPEN_AT}))
    (call $pread (i32.const ${PREAD_AT}))
    (i32.store (i32.const ${IOV_AT}) (i32.const ${RESULTS_AT}))
    (i32.store (i32.const ${IOV_AT + 4}) (i32.const ${RESULT_BYTES}))
    (drop (call $fd_write (i32.const 1) (i32.const ${IOV_AT}) (i32.const 1) (i32.const ${COUNT_AT})))))`;
}

async function compile(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt();
  const module = compiler.parseWat("devfs-truncate.wat", wat, { bulk_memory: true });
  try {
    return new Uint8Array(module.toBinary({}).buffer);
  } finally {
    module.destroy();
  }
}

/** The errno a write through an open of `path` reports, as on Linux. */
function writeErrno(path: string): number {
  return path === "dev/full" ? ENOSPC : SUCCESS;
}

let runtime: Runtime | undefined;
let results: readonly number[] = [];

beforeAll(async () => {
  runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  });
  runtime.registerAdapter("preview1", (context, service) =>
    service.launchWorker(context, {
      worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  const source = await compile(guestWat());
  runtime.registerProgram(PROGRAM, { adapter: "preview1", source });
  await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 });
  const run = await runtime.run(PROGRAM, [], { stdout: { limitBytes: 256 } });
  expect(run.exit).toMatchObject({ kind: "exited", code: 0 });
  results = Array.from(run.stdout.bytes);
  expect(results.length).toBe(RESULT_BYTES);
}, 30_000);

afterAll(async () => {
  await runtime?.dispose();
});

test("an O_TRUNC open of each devfs byte device succeeds and leaves the device alone", () => {
  const observed = OPENS.map((open, index) => ({
    ...open,
    open: results[2 * index],
    write: results[2 * index + 1],
  }));
  const linux = OPENS.map((open) => ({ ...open, open: SUCCESS, write: writeErrno(open.path) }));
  expect(observed).toEqual(linux);
});

test("reopening a device through /dev/fd/N with O_TRUNC succeeds", () => {
  const offset = REOPEN_AT - RESULTS_AT;
  expect(results.slice(offset, offset + 2)).toEqual([SUCCESS, writeErrno(REOPENED)]);
});

test("pread of /dev/zero fills the buffer with zeros, as read does", () => {
  const offset = PREAD_AT - RESULTS_AT;
  const zeros = Array.from({ length: PREAD_BYTES }, () => 0);
  expect(results.slice(offset)).toEqual([SUCCESS, PREAD_BYTES].concat(zeros));
});
