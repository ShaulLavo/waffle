import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spyOn, test } from "bun:test";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import type { FileHandle, FileStat, ResolvedPath } from "@waffle-os/runtime/adapter/worker";
import { FilesystemClient } from "@waffle-os/runtime/adapter/worker";
import {
  runFamilyAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts";
import { sha256, zlibArchivePath } from "../scripts/build-tar.ts";
import lock from "../sources.lock.json" with { type: "json" };
import { tar } from "../src/index.ts";
import {
  command,
  makeRawTar,
  native,
  nativeIdentity,
  text,
  withFixtures,
  type ArchiveCase,
  type FixtureSet,
  type Observation,
} from "./fixtures.ts";

const empty = (name: string) => ({ name, programs: [] });

interface FsHelper {
  readonly stat: (path: string, follow?: boolean) => Promise<FileStat>;
  readonly setMode: (path: string, mode: number) => Promise<void>;
  readonly setMtime: (path: string, seconds: number) => Promise<void>;
  readonly symlink: (path: string, target: string) => Promise<void>;
  readonly readlink: (path: string) => Promise<string>;
  readonly link: (fromPath: string, toPath: string) => Promise<void>;
}

async function withFsHelper<T>(runtime: Runtime, run: (fs: FsHelper) => Promise<T>): Promise<T> {
  const client = new FilesystemClient(
    runtime.filesystem.connect(runtime.filesystem.createIdentity()),
  );
  try {
    const root: FileHandle = client.preopen("/");
    client.retain(root);
    const resolveAt = (path: string, follow: boolean): ResolvedPath => {
      assert.ok(path.startsWith("/"), `Expected absolute path: ${path}`);
      const rel = path.slice(1);
      const result = client.resolve(root, rel, follow);
      assert.ok(typeof result === "object", `Failed to resolve ${path}: ${String(result)}`);
      return result;
    };
    const helper: FsHelper = {
      async stat(path, follow = false) {
        const resolved = resolveAt(path, follow);
        assert.ok(resolved.node !== undefined, `Missing path: ${path}`);
        return client.stat(resolved.node);
      },
      async setMode(path, mode) {
        const resolved = resolveAt(path, false);
        assert.ok(resolved.node !== undefined, `Missing path for setMode: ${path}`);
        const rc = client.setMode(resolved.node, mode);
        assert.equal(rc, 0, `setMode(${path}, 0o${mode.toString(8)}) failed with errno ${rc}`);
      },
      async setMtime(path, seconds) {
        const resolved = resolveAt(path, false);
        assert.ok(resolved.node !== undefined, `Missing path for setMtime: ${path}`);
        const ns = BigInt(seconds) * 1_000_000_000n;
        const rc = client.setTimes(resolved.node, ns, ns);
        assert.equal(rc, 0, `setTimes(${path}) failed with errno ${rc}`);
      },
      async symlink(path, target) {
        const resolved = resolveAt(path, false);
        const rc = client.symlink(resolved, target);
        assert.equal(rc, 0, `symlink(${path} -> ${target}) failed with errno ${rc}`);
      },
      async readlink(path) {
        const resolved = resolveAt(path, false);
        assert.ok(resolved.node !== undefined, `Missing symlink: ${path}`);
        return client.readlink(resolved.node);
      },
      async link(fromPath, toPath) {
        const from = resolveAt(fromPath, false);
        const to = resolveAt(toPath, false);
        const rc = client.link(from, to);
        assert.equal(rc, 0, `link(${fromPath} -> ${toPath}) failed with errno ${rc}`);
      },
    };
    return await run(helper);
  } finally {
    client.dispose();
  }
}

async function execute(
  session: FamilyAcceptanceSession,
  fixture: ArchiveCase,
  options: {
    readonly path?: string;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  } = {},
): Promise<Execution> {
  const input = session.filledPipe(fixture.input ?? new Uint8Array());
  try {
    return await session.exec({
      executable: options.path ?? "/usr/bin/tar",
      argv: ["tar"].concat(fixture.args),
      cwd: options.cwd ?? fixture.cwd ?? "/",
      env: options.env ?? {
        PATH: "/usr/bin:/bin",
        TZ: "UTC",
        LC_ALL: "C",
        LANG: "C",
        NO_COLOR: "1",
      },
      fds: [
        { child: 0, parent: input },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    });
  } finally {
    session.descriptors.close(input);
  }
}

function expectExited(result: Execution, expectedCode: number, label: string): void {
  assert.equal(result.exit.kind, "exited", `${label}: ${JSON.stringify(result.exit)}`);
  assert.equal(result.exit.code, expectedCode, `${label}: stderr=${text(result.stderr)}`);
}

function expectFailed(result: Execution, label: string): void {
  assert.equal(result.exit.kind, "exited", `${label}: ${JSON.stringify(result.exit)}`);
  assert.notEqual(result.exit.code, 0, `${label}: expected non-zero exit`);
}

function compareOracle(
  result: Execution,
  expected: Observation,
  name: string,
  fixtureRoot: string,
): void {
  expectExited(result, expected.status, name);
  assert.deepEqual(result.stdout, new Uint8Array(expected.stdout), `${name}: stdout`);
  const normalize = (value: string, root: string) =>
    value.replaceAll(`${root}/`, "").replaceAll("/owned-tar/", "").replaceAll("owned-tar/", "");
  assert.equal(
    normalize(text(result.stderr), "/owned-tar"),
    normalize(text(expected.stderr), fixtureRoot),
    `${name}: stderr`,
  );
}

async function seedFixtureArchives(session: FamilyAcceptanceSession, fixtures: FixtureSet) {
  await session.filesystem.mkdirp("/owned-tar/source");
  await session.filesystem.writeFile("/unrelated-sentinel", "untouched");
  for (const name of ["fixture.tar", "fixture.tar.gz", "corrupt.tar.gz", "invalid.tar"]) {
    await session.filesystem.writeFile(
      `/owned-tar/${name}`,
      readFileSync(resolve(fixtures.directory, name)),
    );
  }
}

async function proveOracleListing(session: FamilyAcceptanceSession, fixtures: FixtureSet) {
  const help = await execute(session, { name: "bsdtar help", args: ["--help"] });
  expectExited(help, 0, "bsdtar --help");
  const helpText = text(help.stdout);
  assert.match(helpText, /bsdtar/);
  assert.match(helpText, /-c Create/);
  assert.match(helpText, /-x Extract/);
  assert.match(helpText, /ownership, ACLs, xattrs, file flags unsupported on WASI/);

  for (const fixture of fixtures.cases) {
    const rootedArgs = fixture.args.map((arg) =>
      [
        "fixture.tar",
        "fixture.tar.gz",
        "corrupt.tar.gz",
        "invalid.tar",
        "missing.tar",
        "source",
      ].includes(arg)
        ? `owned-tar/${arg}`
        : arg,
    );
    const expected = command(native, fixture.args, fixtures.directory, fixture.input);
    const result = await execute(session, { ...fixture, args: rootedArgs });
    compareOracle(result, expected, fixture.name, fixtures.directory);
  }

  const alias = await execute(
    session,
    { name: "alias /bin/tar", args: ["-tf", "owned-tar/fixture.tar"] },
    { path: "/bin/tar" },
  );
  expectExited(alias, 0, "/bin/tar alias");
  assert.equal(text(alias.stdout), fixtures.expectedList);
}

async function proveCreateListExtractRoundTrip(session: FamilyAcceptanceSession) {
  const src = "/owned-tar/roundtrip-src";
  await session.filesystem.mkdirp(`${src}/tree/sub`);
  await session.filesystem.mkdirp(`${src}/rodir`);
  await session.filesystem.mkdirp(`${src}/sticky`);

  const binaryPayload = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) % 251);
  await session.filesystem.writeFile(`${src}/alpha.txt`, "alpha\nsecond line\n");
  await session.filesystem.writeFile(`${src}/run.sh`, "#!/bin/sh\necho ok\n");
  await session.filesystem.writeFile(`${src}/readonly.txt`, "read-only content\n");
  await session.filesystem.writeFile(`${src}/secret.txt`, "private 0600\n");
  await session.filesystem.writeFile(`${src}/café-日本語.txt`, "unicode payload\n");
  await session.filesystem.writeFile(`${src}/tree/sub/binary`, binaryPayload);
  await session.filesystem.writeFile(`${src}/rodir/inside.txt`, "inside readonly dir\n");
  await session.filesystem.writeFile(`${src}/hard-a.txt`, "shared inode bytes\n");

  const fixedMtime = 1_700_000_123;
  await withFsHelper(session.runtime, async (fs) => {
    await fs.link(`${src}/hard-a.txt`, `${src}/hard-b.txt`);
    await fs.symlink(`${src}/link-alpha`, "alpha.txt");
    await fs.symlink(`${src}/dangling`, "does-not-exist");

    await fs.setMode(`${src}/alpha.txt`, 0o644);
    await fs.setMode(`${src}/run.sh`, 0o755);
    await fs.setMode(`${src}/readonly.txt`, 0o444);
    await fs.setMode(`${src}/secret.txt`, 0o600);
    await fs.setMode(`${src}/café-日本語.txt`, 0o644);
    await fs.setMode(`${src}/tree/sub/binary`, 0o640);
    await fs.setMode(`${src}/rodir/inside.txt`, 0o644);
    await fs.setMode(`${src}/hard-a.txt`, 0o644);
    await fs.setMode(`${src}/tree`, 0o755);
    await fs.setMode(`${src}/tree/sub`, 0o750);
    await fs.setMode(`${src}/sticky`, 0o1777);

    for (const p of [
      `${src}/alpha.txt`,
      `${src}/run.sh`,
      `${src}/readonly.txt`,
      `${src}/secret.txt`,
      `${src}/café-日本語.txt`,
      `${src}/rodir/inside.txt`,
      `${src}/hard-a.txt`,
      `${src}/rodir`,
    ]) {
      await fs.setMtime(p, fixedMtime);
    }
    // Lock rodir to 0555 after populating its child.
    await fs.setMode(`${src}/rodir`, 0o555);
  });

  const members = [
    "alpha.txt",
    "run.sh",
    "readonly.txt",
    "secret.txt",
    "café-日本語.txt",
    "tree",
    "rodir",
    "sticky",
    "hard-a.txt",
    "hard-b.txt",
    "link-alpha",
    "dangling",
  ];
  const created = await execute(session, {
    name: "create gzip archive",
    args: ["-czf", "/owned-tar/roundtrip.tar.gz", "-C", src].concat(members),
  });
  expectExited(created, 0, "create roundtrip.tar.gz");

  const listed = await execute(session, {
    name: "list created gzip archive verbosely",
    args: ["-tvf", "/owned-tar/roundtrip.tar.gz"],
  });
  expectExited(listed, 0, "list roundtrip.tar.gz");
  const listOut = text(listed.stdout);
  assert.match(listOut, /-rwxr-xr-x .* run\.sh/);
  assert.match(listOut, /-r--r--r-- .* readonly\.txt/);
  assert.match(listOut, /-rw------- .* secret\.txt/);
  assert.match(listOut, /dr-xr-xr-x .* rodir\//);
  assert.match(listOut, /drwxrwxrwt .* sticky\//);
  assert.match(listOut, /link-alpha -> alpha\.txt/);
  assert.match(listOut, /dangling -> does-not-exist/);
  assert.match(listOut, /hard-b\.txt link to hard-a\.txt/);

  // Extract with -p: exact modes, deferred readonly dir, sticky dir, symlinks, hard links, mtimes.
  const outPreserve = "/owned-tar/out-preserve";
  await session.filesystem.mkdirp(outPreserve);
  const extractedP = await execute(session, {
    name: "extract with -p",
    args: ["-xzpf", "/owned-tar/roundtrip.tar.gz", "-C", outPreserve],
  });
  expectExited(extractedP, 0, "extract -xzpf");

  assert.equal(
    text((await session.filesystem.readFile(`${outPreserve}/alpha.txt`))!),
    "alpha\nsecond line\n",
  );
  assert.equal(
    text((await session.filesystem.readFile(`${outPreserve}/café-日本語.txt`))!),
    "unicode payload\n",
  );
  assert.equal(
    text((await session.filesystem.readFile(`${outPreserve}/rodir/inside.txt`))!),
    "inside readonly dir\n",
  );
  assert.deepEqual(
    await session.filesystem.readFile(`${outPreserve}/tree/sub/binary`),
    binaryPayload,
  );

  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${outPreserve}/alpha.txt`)).mode, 0o644);
    assert.equal((await fs.stat(`${outPreserve}/run.sh`)).mode, 0o755);
    assert.equal((await fs.stat(`${outPreserve}/readonly.txt`)).mode, 0o444);
    assert.equal((await fs.stat(`${outPreserve}/secret.txt`)).mode, 0o600);
    assert.equal((await fs.stat(`${outPreserve}/café-日本語.txt`)).mode, 0o644);
    assert.equal((await fs.stat(`${outPreserve}/tree/sub/binary`)).mode, 0o640);
    assert.equal((await fs.stat(`${outPreserve}/tree`)).mode, 0o755);
    assert.equal((await fs.stat(`${outPreserve}/tree/sub`)).mode, 0o750);
    assert.equal((await fs.stat(`${outPreserve}/rodir`)).mode, 0o555);
    assert.equal((await fs.stat(`${outPreserve}/sticky`)).mode, 0o1777);

    const alphaStat = await fs.stat(`${outPreserve}/alpha.txt`);
    assert.equal(alphaStat.mtime, BigInt(fixedMtime) * 1_000_000_000n);

    assert.equal(await fs.readlink(`${outPreserve}/link-alpha`), "alpha.txt");
    assert.equal(await fs.readlink(`${outPreserve}/dangling`), "does-not-exist");

    const hardA = await fs.stat(`${outPreserve}/hard-a.txt`);
    const hardB = await fs.stat(`${outPreserve}/hard-b.txt`);
    assert.equal(hardA.ino, hardB.ino, "hard links must share inode");
    assert.equal(hardA.nlink, 2, "hard link nlink must be 2");
    assert.equal(hardB.nlink, 2, "hard link nlink must be 2");
  });

  // Extract without -p (and with explicit -o / --no-same-owner): applies the inherited 022 umask and strips sticky.
  const outDefault = "/owned-tar/out-default";
  await session.filesystem.mkdirp(outDefault);
  const extractedDefault = await execute(session, {
    name: "extract default without -p",
    args: ["-xozf", "/owned-tar/roundtrip.tar.gz", "--no-same-owner", "-C", outDefault],
  });
  expectExited(extractedDefault, 0, "extract -xozf --no-same-owner");
  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${outDefault}/run.sh`)).mode, 0o755);
    assert.equal((await fs.stat(`${outDefault}/secret.txt`)).mode, 0o600);
    assert.equal((await fs.stat(`${outDefault}/sticky`)).mode, 0o755);
  });

  // tar inherits its parent's live umask and applies it without -p.
  const outMasked = "/owned-tar/out-masked";
  await session.filesystem.mkdirp(outMasked);
  const previous = session.umask(0o027);
  try {
    const extractedMasked = await execute(session, {
      name: "extract under an inherited 027 umask",
      args: ["-xzf", "/owned-tar/roundtrip.tar.gz", "-C", outMasked],
    });
    expectExited(extractedMasked, 0, "extract -xzf under umask 027");
  } finally {
    assert.equal(session.umask(previous), 0o027);
  }
  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${outMasked}/alpha.txt`)).mode, 0o640);
    assert.equal((await fs.stat(`${outMasked}/run.sh`)).mode, 0o750);
    assert.equal((await fs.stat(`${outMasked}/secret.txt`)).mode, 0o600);
    assert.equal((await fs.stat(`${outMasked}/tree`)).mode, 0o750);
    assert.equal((await fs.stat(`${outMasked}/sticky`)).mode, 0o750);
  });

  // Stdout create -> stdin extract pipeline.
  const pipedCreate = await execute(session, {
    name: "create to stdout pipe",
    args: ["-czf", "-", "-C", src, "alpha.txt", "run.sh"],
  });
  expectExited(pipedCreate, 0, "create -czf -");
  assert.ok(pipedCreate.stdout.length > 0);
  const outPipe = "/owned-tar/out-pipe";
  await session.filesystem.mkdirp(outPipe);
  const pipedExtract = await execute(session, {
    name: "extract from stdin pipe",
    args: ["-xzpf", "-", "-C", outPipe],
    input: pipedCreate.stdout,
  });
  expectExited(pipedExtract, 0, "extract -xzpf -");
  assert.equal(
    text((await session.filesystem.readFile(`${outPipe}/alpha.txt`))!),
    "alpha\nsecond line\n",
  );
  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${outPipe}/run.sh`)).mode, 0o755);
  });
}

async function proveGenuineSourceArchives(session: FamilyAcceptanceSession) {
  // 1. Pinned upstream zlib-1.4.tar.gz source archive
  const zlibBytes = readFileSync(zlibArchivePath);
  assert.equal(sha256(zlibBytes), lock.upstream.zlib.archiveSha256);
  await session.filesystem.writeFile("/owned-tar/zlib-1.4.tar.gz", zlibBytes);
  const zlibOut = "/owned-tar/zlib-extracted";
  await session.filesystem.mkdirp(zlibOut);
  const extractZlib = await execute(session, {
    name: "extract genuine zlib-1.4.tar.gz with --strip-components=1",
    args: ["-xzf", "/owned-tar/zlib-1.4.tar.gz", "-C", zlibOut, "--strip-components=1"],
  });
  expectExited(extractZlib, 0, "extract zlib-1.4.tar.gz");
  const license = await session.filesystem.readFile(`${zlibOut}/LICENSE`);
  assert.ok(license, "zlib LICENSE must be extracted");
  assert.equal(sha256(license), lock.upstream.zlib.licenseSha256);
  const files = await session.filesystem.listFiles(zlibOut);
  assert.ok(files.length > 50, `Expected full zlib source tree, found ${files.length} files`);
  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${zlibOut}/configure`)).mode, 0o755);
  });

  // 2. Actual admitted packed @waffle-os/tar package archive
  const archive = process.env.TAR_PACKAGE_ARCHIVE;
  assert.ok(archive, "TAR_PACKAGE_ARCHIVE must be the actual admitted tarball");
  const archiveBytes = readFileSync(archive);
  await session.filesystem.writeFile("/owned-tar/package.tgz", archiveBytes);
  const listed = await execute(session, {
    name: "list actual admitted package archive",
    args: ["-ztf", "/owned-tar/package.tgz"],
  });
  expectExited(listed, 0, "list package.tgz");
  assert.match(text(listed.stdout), /^package\/dist\/tar\.wasm$/m);
  assert.match(text(listed.stdout), /^package\/dist\/THIRD_PARTY_NOTICES\.txt$/m);

  const pkgOut = "/owned-tar/package-extracted";
  await session.filesystem.mkdirp(pkgOut);
  const extractedPkg = await execute(session, {
    name: "extract actual admitted package archive",
    args: ["-xzf", "/owned-tar/package.tgz", "-C", pkgOut, "--strip-components=1"],
  });
  expectExited(extractedPkg, 0, "extract package.tgz");
  const extractedWasm = await session.filesystem.readFile(`${pkgOut}/dist/tar.wasm`);
  assert.ok(extractedWasm, "extracted dist/tar.wasm must exist");
  assert.equal(
    sha256(extractedWasm),
    sha256(readFileSync(resolve(import.meta.dirname, "../dist/tar.wasm"))),
  );
}

async function proveImplicitDirectoryModes(session: FamilyAcceptanceSession) {
  const destination = "/owned-tar/implicit-mode";
  await session.filesystem.mkdirp(destination);
  const archive = makeRawTar([
    { name: "implicit/sub/file.txt", mode: 0o644, content: "payload\n" },
  ]);
  const extracted = await execute(session, {
    name: "extract omitted parent directory entries",
    args: ["-xf", "-", "-C", destination],
    input: archive,
  });
  expectExited(extracted, 0, "extract omitted parents");
  await withFsHelper(session.runtime, async (fs) => {
    assert.equal((await fs.stat(`${destination}/implicit`)).mode, 0o755);
    assert.equal((await fs.stat(`${destination}/implicit/sub`)).mode, 0o755);
  });
  assert.equal(
    text((await session.filesystem.readFile(`${destination}/implicit/sub/file.txt`))!),
    "payload\n",
  );
}

async function proveNegativeControls(session: FamilyAcceptanceSession) {
  const emptyTarget = "/owned-tar/neg-empty";
  await session.filesystem.mkdirp(emptyTarget);

  // 1. Explicit ownership restoration and unsupported metadata flags fail up front with zero mutations.
  const rejectedMetaCases: readonly (readonly [string[], RegExp])[] = [
    [
      ["--same-owner", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--same-owner is not supported on WASI/,
    ],
    [
      ["--acls", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--acls is not supported on WASI/,
    ],
    [
      ["--xattrs", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--xattrs is not supported on WASI/,
    ],
    [
      ["--fflags", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--fflags is not supported on WASI/,
    ],
    [
      ["--mac-metadata", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--mac-metadata is not supported on WASI/,
    ],
    [
      ["--chroot", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
      /--chroot is not supported on WASI/,
    ],
  ];
  for (const [args, pattern] of rejectedMetaCases) {
    const res = await execute(session, { name: `reject ${args[0]}`, args });
    expectFailed(res, `reject ${args.join(" ")}`);
    assert.match(text(res.stderr), pattern);
  }
  assert.equal((await session.filesystem.listFiles(emptyTarget)).length, 0);

  // 2. Unsupported compression options fail explicitly in -c, -t, and -x.
  for (const args of [
    ["-Jtf", "/owned-tar/fixture.tar"],
    ["-jtf", "/owned-tar/fixture.tar"],
    ["--zstd", "-tf", "/owned-tar/fixture.tar"],
    ["--lzma", "-xf", "/owned-tar/fixture.tar", "-C", emptyTarget],
    ["--use-compress-program=cat", "-tf", "/owned-tar/fixture.tar"],
    ["-cJf", "/owned-tar/must-not-exist.tar.xz", "-C", "/owned-tar", "fixture.tar"],
    ["-caf", "/owned-tar/must-not-exist.tar.zst", "-C", "/owned-tar", "fixture.tar"],
    ["-cJaf", "/owned-tar/must-not-exist.tar.gz", "-C", "/owned-tar", "fixture.tar"],
    ["-caf", "/owned-tar/must-not-exist.tar.Z", "-C", "/owned-tar", "fixture.tar"],
  ]) {
    const res = await execute(session, { name: `reject filter ${args[0]}`, args });
    expectFailed(res, `reject filter ${args.join(" ")}`);
    assert.notEqual(text(res.stderr).trim().length, 0);
  }
  assert.equal(await session.filesystem.lookup("/owned-tar/must-not-exist.tar.xz"), undefined);
  assert.equal(await session.filesystem.lookup("/owned-tar/must-not-exist.tar.zst"), undefined);
  assert.equal(await session.filesystem.lookup("/owned-tar/must-not-exist.tar.gz"), undefined);
  assert.equal(await session.filesystem.lookup("/owned-tar/must-not-exist.tar.Z"), undefined);

  // 3. Auto-detected unsupported compressed streams return explicit error, never (null).
  const xzMagic = Uint8Array.from([
    0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x04, 0xe6, 0xd6, 0xb4, 0x46,
  ]);
  const zstMagic = Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58, 0x00, 0x00, 0x00]);
  for (const [label, payload] of [
    ["auto-detect xz", xzMagic],
    ["auto-detect zstd", zstMagic],
  ] as const) {
    const res = await execute(session, { name: label, args: ["-tf", "-"], input: payload });
    expectFailed(res, label);
    const err = text(res.stderr);
    assert.doesNotMatch(err, /\(null\)/);
    assert.match(err, /unavailable on WASI|Unsupported/i);
  }

  // 4. Unsupported special mode bits under -p fail with ENOTSUP; default -x strips them honestly.
  const specialBitArchives: readonly (readonly [string, Uint8Array])[] = [
    ["suid file", makeRawTar([{ name: "suid.bin", mode: 0o4755, content: "x\n" }])],
    ["sgid file", makeRawTar([{ name: "sgid.bin", mode: 0o2755, content: "x\n" }])],
    ["sticky file", makeRawTar([{ name: "sticky.txt", mode: 0o1644, content: "x\n" }])],
    ["sgid dir", makeRawTar([{ name: "sgid-dir/", mode: 0o2755, typeflag: "5" }])],
  ];
  for (const [label, archive] of specialBitArchives) {
    const destP = `/owned-tar/neg-perm-${label.replaceAll(" ", "-")}`;
    await session.filesystem.mkdirp(destP);
    const resP = await execute(session, {
      name: `-xpf rejects ${label}`,
      args: ["-xpf", "-", "-C", destP],
      input: archive,
    });
    expectFailed(resP, `-xpf ${label}`);
    assert.match(text(resP.stderr), /Can't set permissions|Operation not supported|Not supported/i);

    const destNoP = `${destP}-default`;
    await session.filesystem.mkdirp(destNoP);
    const resNoP = await execute(session, {
      name: `default -xf strips ${label}`,
      args: ["-xf", "-", "-C", destNoP],
      input: archive,
    });
    expectExited(resNoP, 0, `default -xf ${label}`);
  }

  // 5. A FIFO entry extracts as a FIFO; device nodes fail with EPERM, as for an unprivileged
  // user, without creating fake files.
  const specialNodes = makeRawTar([
    { name: "myfifo", mode: 0o644, typeflag: "6" },
    { name: "mychar", mode: 0o644, typeflag: "3" },
    { name: "myblk", mode: 0o644, typeflag: "4" },
  ]);
  const specialDest = "/owned-tar/neg-special";
  await session.filesystem.mkdirp(specialDest);
  const specialRes = await execute(session, {
    name: "reject device nodes",
    args: ["-xf", "-", "-C", specialDest],
    input: specialNodes,
  });
  expectFailed(specialRes, "reject device nodes");
  assert.match(text(specialRes.stderr), /mychar: .*Operation not permitted/);
  assert.match(text(specialRes.stderr), /myblk: .*Operation not permitted/);
  assert.equal((await session.filesystem.lookup(`${specialDest}/myfifo`))?.kind, "fifo");
  assert.deepEqual(await session.filesystem.listFiles(specialDest), [`${specialDest}/myfifo`]);

  // 6. Path traversal ('..') is refused without writing outside extraction root.
  const traversal = makeRawTar([{ name: "../escaped.txt", mode: 0o644, content: "nope\n" }]);
  const travDest = "/owned-tar/neg-trav/sub";
  await session.filesystem.mkdirp(travDest);
  const travRes = await execute(session, {
    name: "reject .. traversal",
    args: ["-xf", "-", "-C", travDest],
    input: traversal,
  });
  expectFailed(travRes, "reject .. traversal");
  assert.equal(await session.filesystem.lookup("/owned-tar/neg-trav/escaped.txt"), undefined);

  // Sentinel remains untouched.
  const sentinel = await session.filesystem.readFile("/unrelated-sentinel");
  assert.ok(sentinel);
  assert.equal(text(sentinel), "untouched");
  assert.deepEqual(session.descriptors.inheritable(), [0, 1, 2]);
}

async function withPackedTar<T>(run: (pkg: typeof tar) => Promise<T>): Promise<T> {
  const archive = process.env.TAR_PACKAGE_ARCHIVE;
  if (!archive) return run(tar);
  const buildRoot = resolve(import.meta.dirname, "../.build");
  mkdirSync(buildRoot, { recursive: true });
  const stage = mkdtempSync(resolve(buildRoot, "packed-tar-"));
  try {
    execFileSync("tar", ["-xzf", archive, "-C", stage], { stdio: "pipe", timeout: 15_000 });
    const notices = readFileSync(resolve(stage, "package/dist/THIRD_PARTY_NOTICES.txt"), "utf8");
    for (const notice of lock.upstream.libarchive.sourceNotices) {
      const license = readFileSync(resolve(stage, "package", notice.licensePath), "utf8");
      assert.match(license, /The Regents of the University of California/);
      assert.ok(notices.includes(license), notice.sourcePath);
    }
    const entry = pathToFileURL(resolve(stage, "package/src/index.ts")).href;
    const loaded: unknown = await import(entry);
    assert.ok(loaded && typeof loaded === "object" && "tar" in loaded);
    return await run(loaded.tar as typeof tar);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function withTarRuntime(
  run: (session: FamilyAcceptanceSession, runtime: Runtime) => Promise<void>,
): Promise<void> {
  await withPackedTar(async (tarPackage) => {
    const runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
      programs: { onDemand: [tarPackage.pick("tar")] },
    });
    try {
      await runtime.programs.ready;
      await runFamilyAcceptance({
        runtime,
        workerUrl: new URL("../../waffle/browser/preview1-worker.ts", import.meta.url),
        assets: {
          coreutils: empty("coreutils"),
          findutils: empty("findutils"),
          grep: empty("grep"),
          sed: empty("sed"),
          ripgrep: empty("ripgrep"),
        },
        cases: [
          {
            name: "tar runtime execution",
            family: "coreutils",
            run: (session) => run(session, runtime),
          },
        ],
      });
    } finally {
      await runtime.dispose();
    }
  });
}

async function runRootTarCases(session: FamilyAcceptanceSession, fixtures: FixtureSet) {
  await seedFixtureArchives(session, fixtures);
  await proveOracleListing(session, fixtures);
  await proveCreateListExtractRoundTrip(session);
  await proveGenuineSourceArchives(session);
  await proveImplicitDirectoryModes(session);
  await proveNegativeControls(session);
}

async function runRootTarFixtures(runtime: Runtime, fixtures: FixtureSet) {
  await runFamilyAcceptance({
    runtime,
    workerUrl: new URL("../../waffle/browser/preview1-worker.ts", import.meta.url),
    assets: {
      coreutils: empty("coreutils"),
      findutils: empty("findutils"),
      grep: empty("grep"),
      sed: empty("sed"),
      ripgrep: empty("ripgrep"),
    },
    cases: [
      {
        name: "tar full create/list/extract, source archives, and negative controls",
        family: "coreutils",
        run: (session) => runRootTarCases(session, fixtures),
      },
    ],
  });
}

async function disposeAndRestoreFetch(runtime: Runtime, restore: () => void) {
  try {
    await runtime.dispose();
  } finally {
    restore();
  }
}

async function provePackedRootTar(tarPackage: typeof tar) {
  assert.deepEqual(tarPackage.pick("tar").programs, tarPackage.pick("/bin/tar").programs);
  assert.equal(tarPackage.pick("tar").programs[0], tarPackage.programs[0]);
  const definition = tarPackage.programs[0];
  assert.ok(definition?.wasm);
  const originalFetch = globalThis.fetch;
  let downloads = 0;
  const trackedFetch = Object.assign(
    (...args: Parameters<typeof fetch>) => {
      const input = args[0];
      const url = input instanceof Request ? input.url : String(input);
      if (url === definition.wasm?.href) downloads++;
      return originalFetch(...args);
    },
    { preconnect: originalFetch.preconnect },
  );
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(trackedFetch);
  const runtime = createRuntime({
    workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: {
      storage: "memory",
    },
    programs: { onDemand: [tarPackage.pick("tar")] },
  });
  try {
    await runtime.programs.ready;
    assert.equal(downloads, 0);
    assert.equal(runtime.programs.get("tar"), runtime.programs.get("/bin/tar"));
    assert.equal(runtime.programs.get("tar")?.state.kind, "registered");
    await withFixtures((fixtures) => runRootTarFixtures(runtime, fixtures));
    assert.equal(downloads, 1);
    assert.equal(runtime.programs.get("tar")?.state.kind, "loaded");
    const handle = runtime.programs.get("tar");
    assert.ok(handle);
    await handle.remove();
    assert.equal(handle.state.kind, "removed");
    assert.equal(await runtime.filesystem.lookup("/usr/bin/tar"), undefined);
    assert.equal(await runtime.filesystem.lookup("/bin/tar"), undefined);
  } finally {
    await disposeAndRestoreFetch(runtime, fetchSpy.mockRestore.bind(fetchSpy));
  }
}

test("upstream bsdtar loads once on demand and passes root/Unicode create, list, extract, mode, link, source-archive, and negative-control acceptance", async () => {
  const identity = nativeIdentity();
  console.log(JSON.stringify(identity));
  await withPackedTar(provePackedRootTar);
}, 120_000);

test("K2: upstream bsdtar resolves relative archives and -C operands from non-root guest cwd without PWD", async () => {
  await withTarRuntime(async (session) => {
    await session.filesystem.mkdirp("/owned-tar/sub");
    await session.filesystem.writeFile("/owned-tar/sub/item.txt", "from-non-root-cwd\n");
    const envNoPwd = { PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C", LANG: "C" };
    const envForgedPwd = { ...envNoPwd, PWD: "/deliberately-wrong" };

    const created = await execute(
      session,
      {
        name: "non-root cwd create without PWD",
        args: ["-cf", "local.tar", "-C", "sub", "item.txt"],
      },
      { cwd: "/owned-tar", env: envNoPwd },
    );
    expectExited(created, 0, "K2 create without PWD");

    const listed = await execute(
      session,
      { name: "non-root cwd list with forged PWD", args: ["-tf", "local.tar"] },
      { cwd: "/owned-tar", env: envForgedPwd },
    );
    expectExited(listed, 0, "K2 list with forged PWD");
    assert.equal(text(listed.stdout), "item.txt\n");

    await session.filesystem.mkdirp("/owned-tar/extracted");
    const extracted = await execute(
      session,
      {
        name: "non-root cwd extract with forged PWD",
        args: ["-xf", "local.tar", "-C", "extracted"],
      },
      { cwd: "/owned-tar", env: envForgedPwd },
    );
    expectExited(extracted, 0, "K2 extract with forged PWD");
    assert.equal(
      text((await session.filesystem.readFile("/owned-tar/extracted/item.txt"))!),
      "from-non-root-cwd\n",
    );
  });
}, 60_000);

test("K10: packed tar round-trips raw non-UTF-8 byte filenames and their modes through the byte-aware capability ABI", async () => {
  await withTarRuntime(async (session) => {
    const encoder = new TextEncoder();
    const rawDir = Uint8Array.from(
      Buffer.concat([encoder.encode("raw-"), Uint8Array.of(0xff), encoder.encode("-dir/")]),
    );
    const rawFile = Uint8Array.from(
      Buffer.concat([rawDir, encoder.encode("file-"), Uint8Array.of(0xfe), encoder.encode(".txt")]),
    );
    const inputArchive = makeRawTar([
      { name: rawDir, mode: 0o750, typeflag: "5" },
      { name: rawFile, mode: 0o755, content: "raw-byte-payload\n" },
    ]);
    await session.filesystem.mkdirp("/k10-out1");
    await session.filesystem.mkdirp("/k10-out2");

    const extracted = await execute(session, {
      name: "K10 extract raw-byte entries with -p",
      args: ["-xpf", "-", "-C", "/k10-out1"],
      input: inputArchive,
    });
    expectExited(extracted, 0, "K10 extract raw-byte entries");

    const repacked = await execute(session, {
      name: "K10 re-archive raw-byte entries",
      args: ["-cf", "-", "--format=ustar", "-C", "/k10-out1", "."],
    });
    expectExited(repacked, 0, "K10 re-archive raw-byte entries");

    // Verify raw byte directory and file names survived unchanged in the re-created archive bytes.
    const haystack = Buffer.from(repacked.stdout);
    assert.ok(
      haystack.includes(Buffer.from(rawDir)),
      "re-archived tar must contain exact raw non-UTF-8 directory bytes",
    );
    assert.ok(
      haystack.includes(Buffer.from(rawFile)),
      "re-archived tar must contain exact raw non-UTF-8 filename bytes",
    );

    const listed = await execute(session, {
      name: "K10 verbose list of round-tripped archive",
      args: ["-tvf", "-"],
      input: repacked.stdout,
    });
    expectExited(listed, 0, "K10 verbose list");
    const listText = text(listed.stdout);
    assert.match(listText, /drwxr-x--- /);
    assert.match(listText, /-rwxr-xr-x /);

    const extractedAgain = await execute(session, {
      name: "K10 second-hop extract with -p",
      args: ["-xpf", "-", "-C", "/k10-out2"],
      input: repacked.stdout,
    });
    expectExited(extractedAgain, 0, "K10 second-hop extract");

    const stdoutExtract = await execute(session, {
      name: "K10 extract payload to stdout",
      args: ["-xOf", "-"],
      input: repacked.stdout,
    });
    expectExited(stdoutExtract, 0, "K10 extract to stdout");
    assert.equal(text(stdoutExtract.stdout), "raw-byte-payload\n");
  });
}, 60_000);
