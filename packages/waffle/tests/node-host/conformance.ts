// Node host conformance: packs the package, installs the archive into a scratch consumer, bundles
// `runner.ts` with the shared fixtures (every runtime import left to the installed package), and
// runs it with Node. Usage: `bun tests/node-host/conformance.ts [--archive <package.tgz>]`.
// The libc leg, `--libc <built fixture directory> --fixture <name>…`, runs the libc oracle
// fixtures instead; `bun run test:libc` starts it with the fixtures it built.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { confirmsRetirement, startOwned } from "../../scripts/owned-command.ts";
import { compileCommandGuests } from "../fixtures/command-guests.ts";
import { compileProcessGroupGuests } from "../fixtures/process-groups-guests.ts";
import { compileTtyGuests } from "../fixtures/tty-guests.ts";
import {
  NODE_HOST_CASES,
  NODE_HOST_GUESTS,
  NODE_HOST_LIBC_CASES,
  NODE_HOST_LIBC_FIXTURES,
  NODE_HOST_LIBC_OPTION,
  NODE_HOST_RESULT_PREFIX,
  type NodeHostLibcFixture,
  type NodeHostResult,
  type NodeHostResultId,
} from "./cases.ts";

const packageRoot = resolve(import.meta.dir, "../..");
const packageName = "@waffle-os/runtime";
/** The Node line CI installs; an older Node lacks the module hooks and Worker scope this needs. */
const NODE_MAJOR = 26;
const COMMAND_TIMEOUT_MS = 600_000;
/** Generous cap on the whole Node run; it checks outcomes, not durations. */
const RUN_TIMEOUT_MS = 300_000;

async function run(command: readonly string[], cwd: string, timeoutMs = COMMAND_TIMEOUT_MS) {
  const result = await startOwned(command, { cwd, output: "pipe", timeoutMs }).result;
  if (result.exitCode === 0 && !result.stopped) return result.stdout;
  const status = result.stopped ? `${result.exitCode}, interrupted or timed out` : result.exitCode;
  throw new Error(`${command.join(" ")} failed (${status}):\n${result.stderr}\n${result.stdout}`);
}

async function pack(scratch: string): Promise<string> {
  const directory = join(scratch, "archive");
  await mkdir(directory);
  await run(["bun", "pm", "pack", "--destination", directory], packageRoot);
  const archives = (await readdir(directory)).filter((entry) => entry.endsWith(".tgz"));
  if (archives.length !== 1)
    throw new Error(`expected one package archive, found ${archives.length}`);
  return join(directory, archives[0]!);
}

async function installConsumer(consumer: string, archive: string): Promise<void> {
  await mkdir(consumer);
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "waffle-node-host-consumer",
      private: true,
      type: "module",
      dependencies: { [packageName]: `file:${archive}` },
    }) + "\n",
  );
  await run(
    [
      "bun",
      "install",
      "--no-progress",
      "--ignore-scripts",
      "--linker=hoisted",
      "--backend=copyfile",
    ],
    consumer,
  );
}

function encodeGuests(guests: Iterable<readonly [string, Uint8Array]>): string {
  return JSON.stringify(
    Object.fromEntries(
      Array.from(guests, ([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]),
    ),
  );
}

/** The shared fixtures' guests, compiled here because the compiler is a development tool. */
async function writeGuests(directory: string): Promise<void> {
  await mkdir(directory);
  const command = Array.from(
    await compileCommandGuests(),
    ([name, bytes]) => [name, bytes] as const,
  );
  await writeFile(join(directory, NODE_HOST_GUESTS.command), encodeGuests(command));
  await writeFile(
    join(directory, NODE_HOST_GUESTS.processGroups),
    encodeGuests(Object.entries(await compileProcessGroupGuests())),
  );
  await writeFile(
    join(directory, NODE_HOST_GUESTS.tty),
    encodeGuests(Object.entries(await compileTtyGuests())),
  );
}

/** The built libc fixtures and the native output each must print, for the libc leg. */
async function writeLibcGuests(directory: string, built: string): Promise<void> {
  await mkdir(directory);
  const fixtures: NodeHostLibcFixture[] = [];
  for (const name of NODE_HOST_LIBC_FIXTURES)
    fixtures.push({
      name,
      wasm: (await readFile(join(built, `${name}.wasm`))).toString("base64"),
      expected: await readFile(join(packageRoot, `tests/fixtures/${name}.expected`), "utf8"),
    });
  await writeFile(join(directory, NODE_HOST_GUESTS.libc), JSON.stringify(fixtures));
}

/** The libc leg runs exactly the pinned fixtures; a fixture `test:libc` adds must be added here. */
function checkLibcFixtures(names: readonly string[]): void {
  if (JSON.stringify(names) === JSON.stringify(NODE_HOST_LIBC_FIXTURES)) return;
  throw new Error(
    `libc fixtures ${JSON.stringify(names)} differ from NODE_HOST_LIBC_FIXTURES ${JSON.stringify(NODE_HOST_LIBC_FIXTURES)}`,
  );
}

const runtimeSource = join(packageRoot, "runtime.ts");
/** Only the runner and the shared fixtures may be bundled; everything else is the install's. */
const bundledRoots = [join(packageRoot, "tests/node-host/"), join(packageRoot, "tests/fixtures/")];

/** Bundle the runner and its load hooks, leaving every runtime import to the installed package. */
async function bundle(outdir: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [
      join(import.meta.dir, "runner.ts"),
      join(import.meta.dir, "load-hooks.ts"),
      join(packageRoot, "tests/fixtures/node-worker-scope-entry.ts"),
    ],
    outdir,
    naming: "[name].[ext]",
    target: "node",
    format: "esm",
    metafile: true,
    external: [packageName, `${packageName}/*`],
    plugins: [
      {
        name: "installed-runtime",
        setup(build) {
          build.onResolve({ filter: /runtime\.js$/ }, (args) =>
            resolve(args.resolveDir, args.path.replace(/\.js$/, ".ts")) === runtimeSource
              ? { path: packageName, external: true }
              : undefined,
          );
        },
      },
    ],
  });
  if (!built.success || !built.metafile)
    throw new AggregateError(built.logs, "runner bundle failed");
  const leaked = Object.keys(built.metafile.inputs)
    .map((input) => resolve(packageRoot, input))
    .filter((input) => !bundledRoots.some((root) => input.startsWith(root)));
  if (leaked.length > 0)
    throw new Error(
      `runner bundle includes package sources: ${leaked.map((input) => relative(packageRoot, input)).join(", ")}`,
    );
}

async function checkNode(consumer: string): Promise<void> {
  const version = (await run(["node", "--version"], consumer)).trim();
  const major = Number(/^v(\d+)\./.exec(version)?.[1]);
  if (major < NODE_MAJOR)
    throw new Error(`Node ${NODE_MAJOR} or newer is required, found ${version}`);
}

/** Every case ran, in order, and none failed. */
export function checkResults(
  stdout: string,
  cases: readonly NodeHostResultId[] = NODE_HOST_CASES,
): string[] {
  const results = stdout
    .split("\n")
    .filter((line) => line.startsWith(NODE_HOST_RESULT_PREFIX))
    .map((line) => JSON.parse(line.slice(NODE_HOST_RESULT_PREFIX.length)) as NodeHostResult);
  const ran = results.map((result) => result.id);
  const problems: string[] = [];
  if (JSON.stringify(ran) !== JSON.stringify(cases))
    problems.push(`ran ${JSON.stringify(ran)}, expected ${JSON.stringify(cases)}`);
  for (const { id, failures } of results)
    for (const failure of failures) problems.push(`${id}: ${failure}`);
  return problems;
}

/** The libc leg: the oracle fixtures built in `directory`. Without it the host cases run. */
interface LibcLeg {
  readonly directory: string;
}

async function conform(
  scratch: string,
  retained: string | undefined,
  libc: LibcLeg | undefined,
): Promise<void> {
  const archive = retained ? resolve(retained) : await pack(scratch);
  const consumer = join(scratch, "consumer");
  const guests = join(consumer, "guests");
  await installConsumer(consumer, archive);
  await checkNode(consumer);
  if (libc) await writeLibcGuests(guests, libc.directory);
  else await writeGuests(guests);
  await bundle(join(consumer, "conformance"));
  // A V8 flag on the page process: service threads inherit it, as they inherit `--import`.
  const command = [
    "node",
    "--max-old-space-size=4096",
    "--import",
    "./conformance/load-hooks.js",
    "./conformance/runner.js",
  ].concat(libc ? [`--${NODE_HOST_LIBC_OPTION}`, guests] : [guests]);
  const result = await startOwned(command, {
    cwd: consumer,
    output: "pipe",
    timeoutMs: RUN_TIMEOUT_MS,
  }).result;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  const cases = libc ? NODE_HOST_LIBC_CASES : NODE_HOST_CASES;
  const problems = checkResults(result.stdout, cases);
  if (result.stopped) problems.push("the Node run did not exit: a Worker thread or handle leaked");
  else if (result.exitCode !== 0) problems.push(`the Node run exited with ${result.exitCode}`);
  if (problems.length > 0) throw new Error(`Node host conformance failed:\n${problems.join("\n")}`);
  const kind = libc ? "libc fixture" : "host";
  console.log(`Node host conformance: ${cases.length} ${kind} cases passed`);
}

function parseLibcLeg(
  directory: string | undefined,
  fixtures: readonly string[],
): LibcLeg | undefined {
  if (directory === undefined) {
    if (fixtures.length > 0)
      throw new Error(`--fixture needs --${NODE_HOST_LIBC_OPTION} <built fixture directory>`);
    return undefined;
  }
  checkLibcFixtures(fixtures);
  return { directory: resolve(directory) };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      archive: { type: "string" },
      [NODE_HOST_LIBC_OPTION]: { type: "string" },
      fixture: { type: "string", multiple: true, default: [] },
    },
  });
  const libc = parseLibcLeg(values[NODE_HOST_LIBC_OPTION], values.fixture);
  const scratch = await mkdtemp(join(tmpdir(), "waffle-node-host-"));
  try {
    await conform(scratch, values.archive, libc);
  } finally {
    if (confirmsRetirement()) await rm(scratch, { recursive: true, force: true });
    else console.error(`Cleanup is left to the outer owner; retained scratch: ${scratch}`);
  }
}
