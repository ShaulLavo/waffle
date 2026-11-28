import { defineProgramPackage } from "@waffle-os/runtime/programs/catalog";
import type { FileIdentityCondition, Runtime } from "@waffle-os/runtime";

/** Bundler-visible URL for the prepared CLI script. */
export const GIT_CLI_URL = new URL("../dist/git-cli.js", import.meta.url);

export interface GitProgramOptions {
  /** The bundled `dist/git-cli.js` text. Callers fetch it from the package asset URL. */
  readonly source: string;
  /** A registered JavaScript interpreter on this Runtime, for example bun-wasm's `/bin/bun`. */
  readonly interpreter?: string;
  /** Absolute canonical program path. */
  readonly path?: string;
}

export interface GitProgramInstallation {
  readonly path: string;
  /** Remove the script only while the canonical path still names the exact published file revision. */
  dispose(): Promise<void>;
}

export class GitProgramConflictError extends Error {
  readonly code = "GIT_PROGRAM_CONFLICT";
  readonly path: string;
  constructor(path: string) {
    super(`Cannot install git: a different filesystem entry already exists at ${path}`);
    this.path = path;
    this.name = "GitProgramConflictError";
  }
}

const GIT_SCRIPT_MODE = 0o755;

function assertCanonicalPath(name: string): void {
  if (
    !name.startsWith("/") ||
    name.length <= 1 ||
    name.endsWith("/") ||
    name
      .slice(1)
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  )
    throw new TypeError(`Path must be absolute and canonical: ${name}`);
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && "errno" in error && error.errno === 20;
}

/** Install `git` as an interpreter script on the Runtime's filesystem through one authoritative
 * publication boundary. Waffle's shebang admission runs it with the caller's interpreter; no
 * executable is registered here. */
export async function installGitProgram(
  runtime: Runtime,
  options: GitProgramOptions,
): Promise<GitProgramInstallation> {
  if (runtime.disposed) throw new Error("Runtime is disposed");
  const path = options.path ?? "/usr/bin/git";
  const interpreter = options.interpreter ?? "/bin/bun";
  assertCanonicalPath(path);
  assertCanonicalPath(interpreter);
  const bytes = new TextEncoder().encode(`#!${interpreter}\n${options.source}`);
  let published: {
    readonly outcome: "created" | "adopted";
    readonly id: bigint;
    readonly version: bigint;
  };
  try {
    published = await runtime.filesystem.publishFile(path, bytes, {
      mode: GIT_SCRIPT_MODE,
      adoptExisting: true,
    });
  } catch (error) {
    if (isAlreadyExistsError(error)) throw new GitProgramConflictError(path);
    throw error;
  }
  const owned: FileIdentityCondition | undefined =
    published.outcome === "created"
      ? { id: published.id, version: published.version }
      : undefined;
  let disposal: Promise<void> | undefined;
  return {
    path,
    dispose() {
      disposal ??=
        owned === undefined ? Promise.resolve() : removeOwned(runtime, path, owned);
      return disposal;
    },
  };
}

async function removeOwned(
  runtime: Runtime,
  path: string,
  identity: FileIdentityCondition,
): Promise<void> {
  if (runtime.disposed) return;
  await runtime.filesystem.remove(path, { ifIdentity: identity });
}

/** A script package borrows an explicitly registered interpreter. It never installs one. */
export function createGitPackage(options: {
  readonly interpreter: string;
  readonly source?: () => Promise<string>;
}) {
  return defineProgramPackage({
    name: "git",
    programs: [
      {
        path: "/usr/bin/git",
        aliases: ["/bin/git"],
        script: { interpreter: options.interpreter, source: options.source ?? gitSource },
      },
    ],
  });
}

async function gitSource(): Promise<string> {
  const response = await fetch(GIT_CLI_URL);
  if (!response.ok) throw new Error(`Git script fetch failed: ${response.status}`);
  return response.text();
}
