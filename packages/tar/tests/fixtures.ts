import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { nativeBinaryPath, sha256 } from "../scripts/build-tar.ts";

export const native = process.env.TAR_NATIVE ?? nativeBinaryPath;

export interface Observation {
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface ArchiveCase {
  readonly name: string;
  readonly args: readonly string[];
  readonly input?: Uint8Array;
  readonly cwd?: string;
}

export interface RawTarEntry {
  readonly name: string | Uint8Array;
  readonly mode: number;
  readonly typeflag?: string;
  readonly content?: string | Uint8Array;
  readonly linkname?: string | Uint8Array;
  readonly uid?: number;
  readonly gid?: number;
  readonly mtime?: number;
}

const utf8Encoder = new TextEncoder();

function encodeField(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? utf8Encoder.encode(value) : value;
}

function writeOctal(header: Uint8Array, offset: number, width: number, value: number): void {
  const encoded = value.toString(8).padStart(width - 1, "0") + "\0";
  assert.equal(encoded.length, width, `Octal field overflow at ${offset}: ${value}`);
  header.set(utf8Encoder.encode(encoded), offset);
}

/** Build a deterministic POSIX ustar archive directly from raw header and payload bytes. */
export function makeRawTar(entries: readonly RawTarEntry[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const nameBytes = encodeField(entry.name);
    assert.ok(nameBytes.length > 0 && nameBytes.length <= 100, "Raw tar name exceeds 100 bytes");
    header.set(nameBytes, 0);
    writeOctal(header, 100, 8, entry.mode);
    writeOctal(header, 108, 8, entry.uid ?? 1000);
    writeOctal(header, 116, 8, entry.gid ?? 1000);
    const body = entry.content === undefined ? new Uint8Array() : encodeField(entry.content);
    writeOctal(header, 124, 12, body.length);
    writeOctal(header, 136, 12, entry.mtime ?? 1_700_000_000);
    header.fill(0x20, 148, 156);
    header[156] = (entry.typeflag ?? "0").charCodeAt(0);
    if (entry.linkname !== undefined) {
      const linkBytes = encodeField(entry.linkname);
      assert.ok(linkBytes.length <= 100, "Raw tar linkname exceeds 100 bytes");
      header.set(linkBytes, 157);
    }
    header.set(utf8Encoder.encode("ustar\0"), 257);
    header.set(utf8Encoder.encode("00"), 263);
    writeOctal(header, 329, 8, 0);
    writeOctal(header, 337, 8, 0);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    const checksum = sum.toString(8).padStart(6, "0") + "\0 ";
    header.set(utf8Encoder.encode(checksum), 148);
    blocks.push(header);

    if (body.length > 0) {
      const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
      padded.set(body, 0);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, block) => acc + block.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

export function command(
  executable: string,
  args: readonly string[],
  cwd: string,
  input?: Uint8Array,
): Observation {
  const result = spawnSync(executable, args, {
    cwd,
    input,
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC", NO_COLOR: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${executable}: signal ${result.signal}`);
  assert.equal(typeof result.status, "number");
  assert.ok(result.status !== null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function nativeIdentity() {
  const version = text(command(native, ["--version"], "/").stdout).trim();
  assert.match(version, /bsdtar 3\.8\.11 - libarchive 3\.8\.11 zlib\/1\.4/);
  const gnuVersion = text(command("/usr/bin/tar", ["--version"], "/").stdout).split("\n")[0];
  assert.equal(gnuVersion, "tar (GNU tar) 1.35", "this oracle corpus requires GNU tar 1.35");
  return {
    nativeVersion: version,
    nativeSha256: sha256(readFileSync(native)),
    gnuVersion,
    gnuSha256: sha256(readFileSync("/usr/bin/tar")),
  };
}

export interface FixtureSet {
  readonly directory: string;
  readonly archive: Uint8Array;
  readonly gzip: Uint8Array;
  readonly corruptGzip: Uint8Array;
  readonly cases: readonly ArchiveCase[];
  readonly expectedList: string;
}

export async function withFixtures<T>(run: (fixtures: FixtureSet) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(
    resolve(process.env.TAR_SCRATCH_ROOT ?? "/work/tmp", "waffle-tar-fixture-"),
  );
  try {
    return await run(makeFixtures(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function makeFixtures(directory: string): FixtureSet {
  const source = resolve(directory, "source");
  mkdirSync(resolve(source, "tree/sub"), { recursive: true });
  writeFileSync(resolve(source, "alpha.txt"), "alpha\nsecond line\n");
  writeFileSync(
    resolve(source, "tree/sub/binary"),
    Uint8Array.from({ length: 9000 }, (_, index) => index % 251),
  );
  for (const name of ["alpha.txt", "tree", "tree/sub", "tree/sub/binary"]) {
    utimesSync(resolve(source, name), 1_700_000_000, 1_700_000_000);
  }
  const archivePath = resolve(directory, "fixture.tar");
  const produced = command(
    "/usr/bin/tar",
    [
      "--format=ustar",
      "--blocking-factor=1",
      "--sort=name",
      "--owner=1000",
      "--group=1000",
      "--numeric-owner",
      "--mtime=@1700000000",
      "--mode=0755",
      "-cf",
      archivePath,
      "-C",
      source,
      "alpha.txt",
      "tree",
    ],
    directory,
  );
  assert.equal(produced.status, 0, text(produced.stderr));
  const archive = readFileSync(archivePath);
  assert.equal(sha256(archive), "918988ada7dc61ddcda879f47af68b04e420539464e2863946ef38b6e524b9df");
  const compressed = command("/usr/bin/gzip", ["-n", "-c", archivePath], directory);
  assert.equal(compressed.status, 0, text(compressed.stderr));
  const gzip = compressed.stdout;
  assert.equal(sha256(gzip), "5e227e3ec9bad7e895da81242c87ab26d8ad73f4c1b29bfb43fd64154aa42e94");
  writeFileSync(resolve(directory, "fixture.tar.gz"), gzip);
  const corruptGzip = Uint8Array.from(gzip);
  const payloadIndex = Math.min(24, corruptGzip.length - 12);
  const old = corruptGzip[payloadIndex];
  assert.ok(old !== undefined);
  corruptGzip[payloadIndex] = old ^ 255;
  writeFileSync(resolve(directory, "corrupt.tar.gz"), corruptGzip);
  writeFileSync(resolve(directory, "invalid.tar"), "this is not a tar archive\n");

  const cases: ArchiveCase[] = [
    { name: "list file with multiple entries", args: ["-tf", "fixture.tar"] },
    { name: "old keystring list", args: ["tf", "fixture.tar"] },
    { name: "verbose deterministic metadata", args: ["-tvf", "fixture.tar"] },
    { name: "gzip autodetection", args: ["-tf", "fixture.tar.gz"] },
    { name: "explicit gzip", args: ["-ztf", "fixture.tar.gz"] },
    { name: "member selection", args: ["-tf", "fixture.tar", "alpha.txt"] },
    { name: "stdin tar pipeline", args: ["-tf", "-"], input: archive },
    { name: "stdin gzip pipeline", args: ["-ztf", "-"], input: gzip },
    {
      name: "archive path remains relative to original cwd with -C",
      args: ["-C", "source", "-tf", "fixture.tar"],
    },
    { name: "extract member to stdout", args: ["-xOf", "fixture.tar", "alpha.txt"] },
    { name: "missing archive", args: ["-tf", "missing.tar"] },
    { name: "invalid archive", args: ["-tf", "invalid.tar"] },
    { name: "gzip checksum failure", args: ["-tf", "corrupt.tar.gz"] },
  ];

  return {
    directory,
    archive,
    gzip,
    corruptGzip,
    cases,
    expectedList: "alpha.txt\ntree/\ntree/sub/\ntree/sub/binary\n",
  };
}
