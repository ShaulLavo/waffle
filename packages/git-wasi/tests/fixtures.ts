import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
} from "../../../tools/program-build-tools.ts";
import { gitWasiRecipe } from "../scripts/build-git-wasi.ts";

const fixturesSourceDir = resolve(import.meta.dirname, "fixtures");

export const FixtureName = {
  TRUE: "true",
  HOOK: "hook-fixture",
  MARKER: "marker-fixture",
  TEXTCONV: "textconv-fixture",
  PAGER: "pager-fixture",
  CWD_SUCCESSOR: "cwd-successor",
  NOEXEC: "noexec-tool",
} as const;

export type FixtureId = (typeof FixtureName)[keyof typeof FixtureName];

interface FixtureSpec {
  readonly id: FixtureId;
  readonly source: string;
  readonly executable: boolean;
}

const FIXTURE_SPECS: readonly FixtureSpec[] = [
  { id: FixtureName.TRUE, source: "true.c", executable: true },
  { id: FixtureName.HOOK, source: "hook.c", executable: true },
  { id: FixtureName.MARKER, source: "marker.c", executable: true },
  { id: FixtureName.TEXTCONV, source: "textconv.c", executable: true },
  { id: FixtureName.PAGER, source: "pager.c", executable: true },
  { id: FixtureName.CWD_SUCCESSOR, source: "cwd-successor.c", executable: true },
  { id: FixtureName.NOEXEC, source: "noexec.c", executable: false },
];

export interface BuiltFixtures {
  readonly root: string;
  readonly nativeBinDir: string;
  readonly wasmUrls: Readonly<Record<FixtureId, URL>>;
  readonly nativePaths: Readonly<Record<FixtureId, string>>;
  readonly cleanup: () => void;
}

function scratchParent(): string {
  return (
    process.env.GIT_WASI_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  );
}

function compileTestFixture(
  spec: FixtureSpec,
  config: ReturnType<typeof wasiBuildConfiguration>,
  wasmDir: string,
  nativeBinDir: string,
): { readonly wasmUrl: URL; readonly nativePath: string } {
  const sourcePath = resolve(fixturesSourceDir, spec.source);
  const wasmOut = resolve(wasmDir, `${spec.id}.wasm`);
  const nativeOut = resolve(nativeBinDir, spec.id);

  const wasmArgs = [
    `--target=${wasiTarget}`,
    `--sysroot=${config.sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    sourcePath,
    "-o",
    wasmOut,
  ].concat(config.cFlags, config.cLinkFlags);
  execFileSync(config.linker, wasmArgs, { stdio: "inherit" });

  if (spec.id === FixtureName.CWD_SUCCESSOR) {
    verifyWasiGuest(wasmOut, { sdk: config.sdk, commandCwd: "shared" });
  }

  execFileSync("cc", ["-O2", sourcePath, "-o", nativeOut], { stdio: "inherit" });
  chmodSync(nativeOut, spec.executable ? 0o755 : 0o644);
  return { wasmUrl: pathToFileURL(wasmOut), nativePath: nativeOut };
}

export function buildTestFixtures(): BuiltFixtures {
  const config = wasiBuildConfiguration(gitWasiRecipe, { commandCwd: true });
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(gitWasiRecipe);
  execFileSync(sysrootCmd, sysrootArgs, { cwd: gitWasiRecipe.root, stdio: "inherit" });

  const parent = scratchParent();
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "waffle-git-fixtures-"));
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const wasmDir = resolve(root, "wasm");
    const nativeBinDir = resolve(root, "native-bin");
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(nativeBinDir, { recursive: true });

    const wasmUrls = {} as Record<FixtureId, URL>;
    const nativePaths = {} as Record<FixtureId, string>;

    for (const spec of FIXTURE_SPECS) {
      const compiled = compileTestFixture(spec, config, wasmDir, nativeBinDir);
      wasmUrls[spec.id] = compiled.wasmUrl;
      nativePaths[spec.id] = compiled.nativePath;
    }

    return {
      root,
      nativeBinDir,
      wasmUrls,
      nativePaths,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
