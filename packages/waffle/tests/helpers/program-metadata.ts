// Checks that a program package's metadata queries (positive, alias and missing paths) do no
// program work: no fetch, compile, Worker, source load, preparation or launch. A test file that
// uses it registers `useGlobalWorkerRestore(afterEach)` itself.
import { expect, spyOn } from "bun:test";
import { createRuntime, type Runtime } from "../../index.js";
import type { ProgramPackage } from "../../programs/index.js";
import { DescriptorTable } from "../../core/descriptors.js";
import { createProgramShell } from "../fixtures/program-shell.js";
import { onAbandonedTest, realGlobalWorker, swapGlobalWorker } from "./test-worker.js";

export interface MetadataCounts {
  source: number;
  prepare: number;
  launch: number;
}

/** Installs the package on demand in a fresh runtime and queries every path it declares. */
export async function metadataOnly(
  build: (owner: Runtime, counts: MetadataCounts) => ProgramPackage | Promise<ProgramPackage>,
  expected = 0,
): Promise<void> {
  const owned: { runtime?: Runtime; readonly tables: DescriptorTable[] } = { tables: [] };
  try {
    await probe(build, expected, owned);
  } finally {
    await owned.runtime?.dispose();
    for (const table of owned.tables) table.dispose();
  }
}

async function probe(
  build: (owner: Runtime, counts: MetadataCounts) => ProgramPackage | Promise<ProgramPackage>,
  expected: number,
  owned: { runtime?: Runtime; readonly tables: DescriptorTable[] },
): Promise<void> {
  const counts: MetadataCounts = { source: 0, prepare: 0, launch: 0 };
  const fetching = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("metadata fetched payload"),
  );
  const compiling = spyOn(WebAssembly, "compile");
  const streaming = spyOn(WebAssembly, "compileStreaming");
  const instantiating = spyOn(WebAssembly, "instantiate");
  const restoreSpies = () => {
    fetching.mockRestore();
    compiling.mockRestore();
    streaming.mockRestore();
    instantiating.mockRestore();
  };
  const disarmSpies = onAbandonedTest(restoreSpies);
  let restoreWorker = () => {};
  let workers = 0;
  try {
    const owner = createRuntime({
      workers: { fs: new URL("../../browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
      programs: {
        launcher: () => {
          counts.launch++;
          throw new Error("metadata launched worker");
        },
      },
    });
    owned.runtime = owner;
    restoreWorker = swapGlobalWorker(
      class extends realGlobalWorker {
        constructor(...args: ConstructorParameters<typeof Worker>) {
          workers++;
          super(...args);
        }
      },
    );
    const pkg = await build(owner, counts);
    await owner.programs.onDemand(pkg);
    const shell = await createProgramShell(owner, owned.tables);
    for (const program of pkg.programs) {
      expect(await shell.access(program.path)).toBe(expected);
      for (const alias of program.aliases ?? []) expect(await shell.access(alias)).toBe(expected);
      expect(await shell.access(`${program.path}-missing`)).toBe(-44);
    }
    expect(fetching.mock.calls).toHaveLength(0);
    expect(compiling.mock.calls).toHaveLength(0);
    expect(streaming.mock.calls).toHaveLength(0);
    expect(instantiating.mock.calls).toHaveLength(0);
    expect(workers).toBe(0);
    expect(counts).toEqual({ source: 0, prepare: 0, launch: 0 });
    expect(owner.programs.status().every((entry) => entry.state.kind === "registered")).toBe(true);
  } finally {
    restoreSpies();
    restoreWorker();
    disarmSpies();
  }
}
