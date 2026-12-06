import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

export function cargoLicenseFiles(pkg: Record<string, unknown>): string[] {
  const directory = dirname(text(pkg.manifest_path));
  const names = readdirSync(directory).filter((name) =>
    /^(licen[cs]e|copying|notice|unlicense)([._-]|$)/i.test(name),
  );
  names.sort();
  const files = names.map((name) => resolve(directory, name));
  if (typeof pkg.license_file === "string") files.push(resolve(directory, pkg.license_file));
  if (files.length) return Array.from(new Set(files));
  const pinned = pinnedLicense(pkg, directory);
  if (pinned) return [pinned];
  assert.ok(
    pkg.source === null || (typeof pkg.source === "string" && pkg.source.startsWith("git+")),
    `Missing license text for ${text(pkg.name)} ${text(pkg.version)}`,
  );
  // Workspace crates may inherit the repository's license, as Cargo permits.
  for (let parent = dirname(directory); parent !== dirname(parent); parent = dirname(parent)) {
    if (existsSync(resolve(parent, "LICENSE"))) return [resolve(parent, "LICENSE")];
    if (existsSync(resolve(parent, "Cargo.lock"))) break;
  }
  throw new Error(`Missing license text for ${text(pkg.name)} ${text(pkg.version)}`);
}

/** Follow only the locked production/build edges of the selected family roots. */
export function selectedCargoPackages(metadata: unknown, roots: readonly string[]) {
  const source = record(metadata);
  const packages = array(source.packages).map(record);
  const nodes = array(record(source.resolve).nodes).map(record);
  const byId = new Map(packages.map((pkg) => [text(pkg.id), pkg]));
  const graph = new Map(nodes.map((node) => [text(node.id), node]));
  const queue = packages.filter((pkg) => roots.includes(text(pkg.name))).map((pkg) => text(pkg.id));
  for (const root of roots)
    assert.ok(
      packages.some((pkg) => pkg.name === root),
      `Missing family root: ${root}`,
    );
  const selected = new Map<string, Record<string, unknown>>();
  for (const id of queue) {
    if (selected.has(id)) continue;
    const pkg = byId.get(id);
    assert.ok(pkg, `Missing dependency package: ${id}`);
    selected.set(id, pkg);
    const node = graph.get(id);
    assert.ok(node, `Missing dependency node: ${id}`);
    queue.push(...productionDependencies(node));
  }
  return selected;
}

function formatNotices(packages: ReadonlyMap<string, Record<string, unknown>>): string {
  return Array.from(packages.keys())
    .sort()
    .map((id) => {
      const pkg = packages.get(id)!;
      return cargoLicenseFiles(pkg)
        .map(
          (path) =>
            `## ${text(pkg.name)} ${text(pkg.version)} / ${path.split("/").at(-1)}\n\n${readFileSync(path, "utf8")}\n`,
        )
        .join("\n");
    })
    .join("\n");
}

export function rustDependencyNotices(metadata: unknown, roots: readonly string[]): string {
  return formatNotices(selectedCargoPackages(metadata, roots));
}

function productionDependencies(node: Record<string, unknown>): string[] {
  return array(node.deps)
    .map(record)
    .filter((dep) =>
      array(dep.dep_kinds)
        .map(record)
        .some((kind) => kind.kind === null || kind.kind === "build"),
    )
    .map((dep) => text(dep.pkg));
}

export function readCargoMetadata(root: string, features?: string, manifest?: string): unknown {
  const args = [
    "metadata",
    "--offline",
    "--locked",
    "--format-version",
    "1",
    "--filter-platform",
    "wasm32-wasip1",
  ];
  if (features) args.push("--features", features);
  if (manifest) args.push("--manifest-path", manifest);
  return JSON.parse(
    execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }),
  );
}

const wasiLibcLicenses = new URL("./licenses/wasi-libc/", import.meta.url);

/**
 * The pinned wasi-libc license and notice texts, checked against their recorded hashes. Every
 * WASI program links wasi-libc, so every family that ships one ships these texts.
 */
export function wasiLibcLicenseTexts(): { readonly sourcePath: string; readonly text: string }[] {
  const metadata = record(
    JSON.parse(readFileSync(new URL("wasi-libc.json", wasiLibcLicenses), "utf8")),
  );
  return Object.entries(record(metadata.files)).map(([name, value]) => {
    const entry = record(value);
    const bytes = readFileSync(new URL(name, wasiLibcLicenses));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      text(entry.sha256),
      `wasi-libc license bytes: ${name}`,
    );
    return { sourcePath: text(entry.sourcePath), text: bytes.toString("utf8") };
  });
}

/** Packed files that carry license or notice text, the ones a reader is pointed at. */
export const noticeFile = /(?:^|\/)(?:[^/]*NOTICES?[^/]*|licenses\/[^/]+\.txt)$/i;

/** A WebAssembly module, whatever the case of its extension. */
export const wasmFile = /\.wasm$/i;

/**
 * For each pinned wasi-libc text, the packed notice file that carries it verbatim. Fails naming
 * every text no notice carries.
 */
export function wasiLibcNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  const ordered = notices.toSorted((a, b) => a.path.localeCompare(b.path));
  const paths = new Set<string>();
  const missing: string[] = [];
  for (const { sourcePath, text } of wasiLibcLicenseTexts()) {
    const notice = ordered.find((candidate) => candidate.text.includes(text));
    if (!notice) {
      missing.push(sourcePath);
      continue;
    }
    paths.add(notice.path);
  }
  assert.equal(
    missing.length,
    0,
    `${context} lacks the wasi-libc notice for: ${missing.join(" ")}`,
  );
  return Array.from(paths).sort((a, b) => a.localeCompare(b));
}

/** Notice sections for the pinned wasi-libc, to append to a family's notices file. */
export function wasiLibcNotices(): string {
  return wasiLibcLicenseTexts()
    .map(({ sourcePath, text }) => `## wasi-libc / ${sourcePath}\n\n${text}\n`)
    .join("\n");
}

export function generateRustNotices(options: {
  readonly root: string;
  readonly packages: readonly string[];
  readonly features?: string;
  readonly prefix?: string;
  /** Family crates with their own Cargo workspace and lockfile; shared crates appear once. */
  readonly isolated?: readonly {
    readonly manifest: string;
    readonly packages: readonly string[];
  }[];
}) {
  const selected = selectedCargoPackages(
    readCargoMetadata(options.root, options.features),
    options.packages,
  );
  for (const workspace of options.isolated ?? []) {
    const metadata = readCargoMetadata(options.root, undefined, workspace.manifest);
    for (const [id, pkg] of selectedCargoPackages(metadata, workspace.packages))
      selected.set(id, pkg);
  }
  const output = resolve(options.root, "dist/THIRD_PARTY_NOTICES.txt");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(
    output,
    [(options.prefix ?? "# Third-party notices\n\n") + formatNotices(selected), wasiLibcNotices()].join(
      "\n",
    ),
  );
}

function pinnedLicense(pkg: Record<string, unknown>, directory: string): string | undefined {
  const identity = `${text(pkg.name)}-${text(pkg.version)}`;
  const pinned = [
    "fluent-langneg-0.13.1",
    "intl_pluralrules-7.0.2",
    "base64-simd-0.8.0",
    "vsimd-0.8.0",
    "blake2b_simd-1.0.5",
  ];
  if (!pinned.includes(identity)) return undefined;
  const receipt = record(
    JSON.parse(readFileSync(new URL(`./licenses/${identity}.json`, import.meta.url), "utf8")),
  );
  const vcs = record(JSON.parse(readFileSync(resolve(directory, ".cargo_vcs_info.json"), "utf8")));
  assert.equal(record(vcs.git).sha1, receipt.revision, "Pinned dependency license source revision");
  const path = new URL(`./licenses/${text(receipt.file)}`, import.meta.url);
  const bytes = readFileSync(path);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    receipt.sha256,
    "Pinned dependency license bytes",
  );
  return fileURLToPath(path);
}
