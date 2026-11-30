import wabt from "wabt";

// Minimal WASI Preview 1 `grep PATTERN FILE` for Vite quickstart bundle tests.
// Reads PATTERN (argv[1]) and FILE (argv[2]) under root preopen fd 3, writes matching lines
// to stdout (fd 1), and exits 0 on match, 1 on no match, or 2 on usage/I/O error.
const grepWat = `(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (memory (export "memory") 1)

  (func $cstrlen (param $ptr i32) (result i32)
    (local $len i32)
    (block $done
      (loop $next
        (br_if $done (i32.eqz (i32.load8_u (i32.add (local.get $ptr) (local.get $len)))))
        (local.set $len (i32.add (local.get $len) (i32.const 1)))
        (br $next)))
    (local.get $len))

  (func $skipSlashes (param $ptr i32) (result i32)
    (block $done
      (loop $next
        (br_if $done (i32.ne (i32.load8_u (local.get $ptr)) (i32.const 47)))
        (local.set $ptr (i32.add (local.get $ptr) (i32.const 1)))
        (br $next)))
    (local.get $ptr))

  (func $matchesAt (param $hay i32) (param $needle i32) (param $len i32) (result i32)
    (local $j i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $j) (local.get $len)))
        (br_if $done
          (i32.ne
            (i32.load8_u (i32.add (local.get $hay) (local.get $j)))
            (i32.load8_u (i32.add (local.get $needle) (local.get $j)))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $next)))
    (i32.eq (local.get $j) (local.get $len)))

  (func $contains (param $hay i32) (param $hayLen i32) (param $needle i32) (param $needleLen i32) (result i32)
    (local $i i32)
    (local $limit i32)
    (local $found i32)
    (if (i32.eqz (local.get $needleLen)) (then (return (i32.const 1))))
    (if (i32.gt_u (local.get $needleLen) (local.get $hayLen)) (then (return (i32.const 0))))
    (local.set $limit (i32.sub (local.get $hayLen) (local.get $needleLen)))
    (block $done
      (loop $next
        (br_if $done (i32.gt_u (local.get $i) (local.get $limit)))
        (local.set $found
          (call $matchesAt (i32.add (local.get $hay) (local.get $i)) (local.get $needle) (local.get $needleLen)))
        (br_if $done (local.get $found))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))
    (local.get $found))

  (func $readChunk (param $fd i32) (param $total i32) (result i32)
    (i32.store (i32.const 128) (i32.add (i32.const 4096) (local.get $total)))
    (i32.store (i32.const 132) (i32.sub (i32.const 4096) (local.get $total)))
    (if (call $fd_read (local.get $fd) (i32.const 128) (i32.const 1) (i32.const 136))
      (then (call $proc_exit (i32.const 2))))
    (i32.load (i32.const 136)))

  (func $readAll (param $fd i32) (result i32)
    (local $total i32)
    (local $nread i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $total) (i32.const 4096)))
        (local.set $nread (call $readChunk (local.get $fd) (local.get $total)))
        (br_if $done (i32.eqz (local.get $nread)))
        (local.set $total (i32.add (local.get $total) (local.get $nread)))
        (br $next)))
    (local.get $total))

  (func $lineEnd (param $pos i32) (param $end i32) (result i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $pos) (local.get $end)))
        (br_if $done (i32.eq (i32.load8_u (local.get $pos)) (i32.const 10)))
        (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
        (br $next)))
    (i32.add (local.get $pos) (i32.lt_u (local.get $pos) (local.get $end))))

  (func $writeLine (param $ptr i32) (param $len i32)
    (i32.store (i32.const 144) (local.get $ptr))
    (i32.store (i32.const 148) (local.get $len))
    (if (call $fd_write (i32.const 1) (i32.const 144) (i32.const 1) (i32.const 152))
      (then (call $proc_exit (i32.const 2)))))

  (func $emitIfMatch (param $ptr i32) (param $len i32) (param $pat i32) (param $patLen i32) (result i32)
    (if (i32.eqz (call $contains (local.get $ptr) (local.get $len) (local.get $pat) (local.get $patLen)))
      (then (return (i32.const 0))))
    (call $writeLine (local.get $ptr) (local.get $len))
    (i32.const 1))

  (func (export "_start")
    (local $pat i32)
    (local $patLen i32)
    (local $path i32)
    (local $pos i32)
    (local $end i32)
    (local $nextPos i32)
    (local $matched i32)
    (if (call $args_sizes_get (i32.const 0) (i32.const 4)) (then (call $proc_exit (i32.const 2))))
    (if (call $args_get (i32.const 16) (i32.const 1024)) (then (call $proc_exit (i32.const 2))))
    (if (i32.ne (i32.load (i32.const 0)) (i32.const 3)) (then (call $proc_exit (i32.const 2))))
    (local.set $pat (i32.load (i32.const 20)))
    (local.set $patLen (call $cstrlen (local.get $pat)))
    (local.set $path (call $skipSlashes (i32.load (i32.const 24))))
    (if (call $path_open
          (i32.const 3) (i32.const 0) (local.get $path) (call $cstrlen (local.get $path))
          (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 8))
      (then (call $proc_exit (i32.const 2))))
    (local.set $pos (i32.const 4096))
    (local.set $end (i32.add (i32.const 4096) (call $readAll (i32.load (i32.const 8)))))
    (block $done
      (loop $lines
        (br_if $done (i32.ge_u (local.get $pos) (local.get $end)))
        (local.set $nextPos (call $lineEnd (local.get $pos) (local.get $end)))
        (local.set $matched
          (i32.or (local.get $matched)
            (call $emitIfMatch
              (local.get $pos) (i32.sub (local.get $nextPos) (local.get $pos))
              (local.get $pat) (local.get $patLen))))
        (local.set $pos (local.get $nextPos))
        (br $lines)))
    (if (i32.eqz (local.get $matched)) (then (call $proc_exit (i32.const 1))))))
`;

export async function wasiGrep(): Promise<Uint8Array> {
  const compiler = await wabt();
  const module = compiler.parseWat("grep.wat", grepWat);
  try {
    return Uint8Array.from(module.toBinary({}).buffer);
  } finally {
    module.destroy();
  }
}
