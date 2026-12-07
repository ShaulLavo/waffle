import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { runExecIntegration, type ExecIntegrationMode } from "./fixtures/exec-integration.js";
import { installExecNodeWorkers } from "./fixtures/exec-node-host.js";
import { useGlobalWorkerRestore } from "./helpers/test-worker.js";
import { SubprocessBudget } from "./owned-subprocess.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

useGlobalWorkerRestore();

const modes: ExecIntegrationMode[] = [
  "replace",
  "start-section-failure",
  "adapter-setup-failure",
  "runtime-trap",
  "twice",
  "preopen-remap",
  "omit-preopen",
  "capacity-control",
  "capacity-exec",
];
const expectedCode = (mode: ExecIntegrationMode) =>
  mode.endsWith("-failure") || mode === "runtime-trap" ? 126 : 0;
for (const mode of modes)
  test(`source consumer exec ${mode} uses real Workers`, async () => {
    const restore = installExecNodeWorkers();
    try {
      const report = await runExecIntegration({
        mode,
        workerUrl: new URL("./fixtures/exec-node-worker.ts", import.meta.url).href,
      });
      console.log(JSON.stringify({ execIntegration: report }));
      expect(report.result).toMatchObject({ kind: "exited", code: expectedCode(mode) });
    } finally {
      restore();
    }
  }, 20000);

test(
  "prepared Node consumers execute the same replacement and capacity controls",
  async () => {
    const scratch = await mkdtemp(
      join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "waffle-exec-node-"),
    );
    const root = resolve(import.meta.dir, "..");
    const budget = new SubprocessBudget("exec-integration.test.ts", testCap(modes.length));
    try {
      const build = await Bun.build({
        entrypoints: [
          join(import.meta.dir, "fixtures/exec-node-control.ts"),
          join(import.meta.dir, "fixtures/exec-node-worker.ts"),
        ],
        outdir: scratch,
        naming: "[name].mjs",
        target: "node",
        format: "esm",
        plugins: [
          {
            name: "prepared-waffle-imports",
            setup(builder) {
              builder.onResolve(
                { filter: /^\.\.\/\.\.\/(browser|core|fs|memory|proc|link|interrupt)\// },
                (args) => ({
                  path: join(
                    root,
                    "dist",
                    relative(root, resolve(args.resolveDir, args.path)).replace(/\.ts$/, ".js"),
                  ),
                  external: true,
                }),
              );
            },
          },
        ],
      });
      if (!build.success)
        throw new AggregateError(build.logs, "prepared exec fixture build failed");
      const controlPath = join(scratch, "exec-node-control.mjs");
      const workerHref = pathToFileURL(join(scratch, "exec-node-worker.mjs")).href;
      const results = new Map<
        ExecIntegrationMode,
        { stdout: string; stderr: string; exitCode: number }
      >();
      let next = 0;
      let failed = false;
      const runWorker = async () => {
        while (!failed && next < modes.length) {
          const mode = modes[next++]!;
          try {
            const ran = await budget.run(["node", controlPath, mode, workerHref], {
              limitMs: CHILD_LIMIT_MS,
            });
            results.set(mode, ran);
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      };
      const settled = await Promise.allSettled(Array.from({ length: 5 }, () => runWorker()));
      const rejected = settled.find((item) => item.status === "rejected");
      if (rejected?.status === "rejected") throw rejected.reason;
      for (const mode of modes) {
        const result = results.get(mode)!;
        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
        console.log(result.stdout.trim());
        expect(JSON.parse(result.stdout).result).toMatchObject({
          kind: "exited",
          code: expectedCode(mode),
        });
      }
    } finally {
      await budget.removeScratch(scratch);
    }
  },
  testCap(modes.length),
);
