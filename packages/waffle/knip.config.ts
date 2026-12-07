import type { KnipConfig } from "knip";
import manifest from "./package.json";

// Package conditions, not directory globs, define the externally consumed API.
const publicSources = Array.from(
  new Set(Object.values(manifest.exports).map((entry) => entry.types.replace(/^\.\//, ""))),
);
const publicIssues = Object.fromEntries(
  publicSources.map((path) => [path, ["exports", "types"] as const]),
);

export default {
  includeEntryExports: true,
  ignoreIssues: {
    ...publicIssues,
    // Generated factory declaration pairs with ignored JS; both tsc modes check its consumers.
    "browser/net/network.buffer.d.ts": ["exports", "types"],
    // The routed service-worker entry invokes installation only in its own global scope.
    "tests/network-browser-service-worker.ts": ["exports"],
    // Browser fixtures invoke this export through the routed module name.
    "tests/fixtures/gpu/async-native.ts": ["exports"],
    // tooling/runtime-size.ts measures this aggregation as the core size entry.
    "core/index.ts": ["exports", "types"],
    // The size-flow fixture exports its requests so the bundler keeps every lazy chunk.
    "tests/fixtures/size-flows/entry.ts": ["exports"],
    // The CLI runner also exports its entry for aggregate consumers.
    "tests/gpu-async-browser-runner.ts": ["exports"],
    // The spawn-latency page calls this export through its served module path.
    "tests/fixtures/spawn-latency.ts": ["exports"],
  },
  tags: ["-@browserEntry", "-@compileFixture", "-@public"],
  workspaces: {
    ".": {
      entry: [
        // The process recycling assets bundle this Worker by path.
        "tests/child-diagnostic-worker.ts",
        "tests/**/*.test.ts",
        "tooling/network-translator.test.ts",
        "tooling/network-source-smoke.ts",
        "tooling/artifact-sizes.ts",
        "tooling/fixtures/page-runner-error-consumer.ts",
        // CI runs the package tests through the stall reporter, which preloads the progress marks.
        "tooling/test-stall/{reporter,supervisor,progress-preload}.ts",
        "tooling/fixtures/stall-{hang,owner,pass,release}.fixture.ts",
        "tests/network-{failure,growth,resource}-control.ts",
        // Launched in a separate Bun process: OPFS handles reserve a process-wide budget.
        "tests/fixtures/opfs-{runtime-budget,takeover}-probe.ts",
        // Launched in a separate Bun process that counts Map lookups before importing the table.
        "tests/fixtures/descriptor-lookups.ts",
        // tests/runtime-size.test.ts bundles this split-build fixture by path.
        "tests/fixtures/size-flows/entry.ts",
        // Bundled and launched in a separate Node --expose-gc process.
        "tests/fixtures/root-return-gc.ts",
        "tests/fixtures/exec-{browser-worker,node-control}.ts",
        // Bundled and launched in a separate Node process with a real kernel Worker.
        "tests/fixtures/kernel-{exit-node-control,node-worker}.ts",
        // Pre-import native getter control and the separate shared-memory growing Worker.
        "tests/fixtures/stable-memory-{reader,grow-worker}.ts",
        // The spawn-latency gate's CLI; it bundles its page fixture by path.
        "tests/spawn-latency-benchmark.ts",
        "tests/page-runner/*-page.ts",
        // The Console control runner bundles these Worker scripts by path.
        "tests/page-runner/console-controls.ts",
        "tests/page-runner/console-control-worker.ts",
        "tests/page-runner/console-late-control-page.ts",
        "tests/page-runner/console-first-line-worker.ts",
        "tests/page-runner/storage-control-worker.ts",
        "tests/page-runner/host-storage-control-worker.ts",
        "tests/page-runner/consumer-control-worker.ts",
        "tests/page-runner/aggregate-error-fixture.ts",
        "tests/page-runner/command-fixtures.ts",
        "tests/page-runner/process-recycling-{fs,error}-control-worker.ts",
        "tests/page-runner/guest-watch-{command,control-phases,stalled-helper}.ts",
        "tests/page-runner/storage-page-control-worker.ts",
        "tests/page-runner/browser-controls-runner.ts",
        "tests/page-runner/key-press-controls-native.ts",
        "tests/page-runner/browser-controls-suite.ts",
        "tests/page-runner/browser-controls-process-fixture.ts",
        // browser-controls-runner.test.ts runs this as a nested `bun test` by path.
        "tests/page-runner/browser-controls-stall-timeout-fixture.ts",
        // reporter.test.ts runs this in its own process by path.
        "tests/page-runner/reporter-intrinsics-fixture.ts",
        "tests/page-runner/asset-hold-controls.ts",
        "testing/page-runner/framework-bootstrap-main.ts",
        "tests/page-runner/framework-controls/installed.ts",
        "tests/network-{page,relay-page,control-page,signal-control,browser-service-worker,relay-browser-runner}.ts",
        "tests/network-listener-browser{,-runner}.ts",
        "tests/gpu-browser-qualification.ts",
        "tests/gpu-browser-runner.ts",
        // CI runs the libc file-mode fixture in each engine after test:libc builds it.
        "tests/posix-modes-browser-runner.ts",
        "tests/link-browser-runner.ts",
        // tooling/test-wasi-libc.ts runs this by path with the built signal guest.
        "tests/signal-libc-browser-runner.ts",
        // Local passive WebKit/native-wait control, bundled and served by its runner.
        "tests/group-futex-browser-runner.ts",
        // Gap 1 regression test (scripts/test-browser.ts). Its runner bundles the page and worker.
        "tests/running-member-reuse-browser{,-runner}.ts",
        "tests/fixtures/running-member-worker.ts",
        "tests/fixtures/lock-attacker-worker.ts",
        // pipe-relay-inflight-readiness.test.ts starts these Workers through a fixtures URL.
        "tests/fixtures/pipe-{scan,supervisor}-worker.ts",
        // Broker stop order test (scripts/test-browser.ts). Its runner bundles page and worker.
        "tests/stop-order-browser{,-runner}.ts",
        "tests/fixtures/stop-order-worker.ts",
        // Timed wait settlement test (scripts/test-browser.ts). Its runner bundles both Workers.
        "tests/wait-async-browser{,-runner}.ts",
        "tests/fixtures/wait-async-{waiter,notifier}.ts",
        // Process start states test (scripts/test-browser.ts). Its runner bundles the page.
        "tests/process-start-browser{,-runner}.ts",
        // Guests that end right after start (scripts/test-browser.ts). Its runner bundles the page.
        "tests/fast-exit-browser{,-runner}.ts",
        "tests/fixtures/fast-exit-worker.ts",
        // Attachment port delivery conformance (scripts/test-browser.ts). Its runner bundles both.
        "tests/attachment-delivery-browser{,-runner}.ts",
        "tests/fixtures/attachment-delivery-worker.ts",
        // Libc C fixtures compared with native output (tooling/test-wasi-libc.ts). Its runner
        // bundles the page.
        "tests/libc-fixture-browser{,-runner}.ts",
        // Silent filesystem Worker exit (scripts/test-browser.ts). Its runner bundles the page.
        "tests/vfs-silent-exit-browser{,-runner}.ts",
        "tests/fixtures/silent-exit-fs-worker.ts",
        // The silent-exit runner bundles this page and its busy Worker fixtures by path.
        "tests/process-owner-exit-browser.ts",
        "tests/fixtures/{busy-exit-fs,busy-exit-guest,busy-exit-opfs,process-owner-exit}-worker.ts",
        // Wasm trap frame symbol diagnostics browser test (scripts/test-browser.ts).
        "tests/interrupt-symbols-browser{,-runner}.ts",
        "tests/fixtures/interrupt-symbols-worker.ts",
        // The packed operation controls bundle a page and two Worker entries by path.
        "tests/operation-diagnostics-browser.ts",
        "tests/fixtures/operation-{observer-worker,page}.ts",
        "tests/bootstrap-arrival-browser-runner.ts",
        // Bundled by the link browser runner before the linker imports execute.
        "tests/fixtures/link-relay-worker.ts",
        "tests/gpu-async-browser-runner.ts",
        "tests/asset-load-recovery-browser-runner.ts",
        "tests/workspace-delete-browser{,-runner}.ts",
        "tests/fixtures/gpu/async-page.ts",
        "tests/fixtures/gpu/async-native.ts",
        "tests/fixtures/gpu/integration-{guest,service-worker,page}.ts",
        "tests/fixtures/gpu/ownership-service-worker.ts",
        "tests/fixtures/gpu/lazy-page.ts",
        "tests/fixtures/gpu/qualification-worker.ts",
        "tests/fixtures/gpu/measurement-{page,worker,runtime,desktop}.ts",
        "tests/installer-symlinks-metadata-types.ts",
        "tests/fixtures/public-vfs-consumer.ts",
        "tests/fixtures/interrupt-dom-consumer.ts",
        "scripts/browser-supervisor.ts",
        "scripts/threads-fixture-producer.test.ts",
        "scripts/c-threads-fixture-producer.test.ts",
        "tests/c-threads-packet-runner.ts",
        "tooling/check-network-rust.ts",
        // The VFS benchmark runner bundles its page and guest Worker entries by path.
        "tooling/vfs-bench/{run,page,guest}.ts",
        "tests/{browser-navigation,process-recycling,network,notification,notification-race,notification-fairness,guest-watch}-browser-runner.ts",
        // The fairness runner bundles real watch, traffic and relay-probe Worker entries.
        "tests/fixtures/notification-{watch,traffic,probed,deadline}-worker.ts",
        "tests/interrupt-browser.ts",
        "tests/interrupt-admitted-browser-runner.ts",
        "tests/fixtures/{browser-cell-clone,interrupt-browser-worker,preopen-node-host,startup-pool-worker}.ts",
        "tests/fixtures/{wasi-command,signal-step}-host.ts",
        "tests/fixtures/{diagnostic-public,start-failure-public}.ts",
        "tests/fixtures/private-authority-cases.ts",
        "tests/fixtures/preview-wire-headers-page.ts",
        // The published storage runner is a command line entry; it bundles the page by path.
        "testing/page-runner/storage-page.ts",
        "tests/memory-group-browser{,-runner}.ts",
        "tests/fixtures/memory-group-worker.ts",
      ],
      project: [
        "*.ts",
        "{browser,core,vfs,group,thread,proc,interrupt,scripts,tooling,tests,testing}/**/*.{ts,js}",
      ],
    },
  },
} satisfies KnipConfig;
