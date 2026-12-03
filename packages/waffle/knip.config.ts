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
  // The schema fixture compiles the generated C header with the host toolchain.
  ignoreBinaries: ["cc"],
  ignoreIssues: {
    ...publicIssues,
    // Generated factory declaration pairs with ignored JS; both tsc modes check its consumers.
    "browser/net/network.buffer.d.ts": ["exports", "types"],
    // The routed service-worker entry invokes installation only in its own global scope.
    "tests/network-browser-service-worker.ts": ["exports"],
    // Browser fixtures invoke this export through the routed module name.
    "tests/fixtures/gpu/async-native.ts": ["exports"],
    // The CLI runner also exports its entry for aggregate consumers.
    "tests/gpu-async-browser-runner.ts": ["exports"],
  },
  tags: ["-@browserEntry", "-@compileFixture", "-@public"],
  workspaces: {
    ".": {
      entry: [
        "tests/**/*.test.ts",
        "tooling/network-translator.test.ts",
        "tooling/network-source-smoke.ts",
        "tooling/fixtures/page-runner-error-consumer.ts",
        "tests/network-{failure,growth,resource}-control.ts",
        // Bundled and launched in a separate Node --expose-gc process.
        "tests/fixtures/root-return-gc.ts",
        "tests/fixtures/exec-{browser-worker,node-control}.ts",
        // Spawned in isolation to observe native API background-rejection delivery.
        "tests/fixtures/indexeddb-background-confirmation.ts",
        // Pre-import native getter control and the separate shared-memory growing Worker.
        "tests/fixtures/stable-memory-{reader,grow-worker}.ts",
        // Bundled dynamically for the storage lifecycle observer's service Worker.
        "testing/fixtures/storage-lifecycle-fs-worker.ts",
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
        "tests/page-runner/root-continuity-control-fixture.ts",
        "tests/page-runner/process-recycling-{fs,error}-control-worker.ts",
        "tests/page-runner/guest-watch-{command,control-phases,stalled-helper}.ts",
        "tests/page-runner/storage-page-control-worker.ts",
        "tests/page-runner/browser-controls-runner.ts",
        "tests/page-runner/key-press-controls-native.ts",
        "tests/page-runner/browser-controls-suite.ts",
        "tests/page-runner/browser-controls-process-fixture.ts",
        "tests/page-runner/asset-hold-controls.ts",
        "testing/page-runner/framework-bootstrap-main.ts",
        "tests/page-runner/framework-controls/installed.ts",
        "tests/network-{page,relay-page,control-page,signal-control,browser-service-worker,relay-browser-runner}.ts",
        "tests/network-listener-browser{,-runner}.ts",
        "tests/gpu-browser-qualification.ts",
        "tests/gpu-browser-runner.ts",
        "tests/link-browser-runner.ts",
        // Local passive WebKit/native-wait control, bundled and served by its runner.
        "tests/group-futex-browser-runner.ts",
        // Gap 1 regression test (scripts/test-browser.ts). Its runner bundles the page and worker.
        "tests/running-member-reuse-browser{,-runner}.ts",
        "tests/fixtures/running-member-worker.ts",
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
        // Wasm trap frame symbol diagnostics browser test (scripts/test-browser.ts).
        "tests/interrupt-symbols-browser{,-runner}.ts",
        "tests/fixtures/interrupt-symbols-worker.ts",
        // The packed operation controls bundle a page and two Worker entries by path.
        "tests/operation-diagnostics-browser.ts",
        "tests/fixtures/operation-{fs-worker,observer-worker,page}.ts",
        "tests/bootstrap-arrival-browser-runner.ts",
        // Bundled by the link browser runner before the linker imports execute.
        "tests/fixtures/link-relay-worker.ts",
        "tests/gpu-async-browser-runner.ts",
        "tests/asset-load-recovery-browser-runner.ts",
        "tests/fixtures/gpu/async-page.ts",
        "tests/fixtures/gpu/async-native.ts",
        "tests/fixtures/gpu/integration-{guest,service-worker,page}.ts",
        "tests/fixtures/gpu/ownership-service-worker.ts",
        "tests/fixtures/gpu/lazy-page.ts",
        "tests/fixtures/gpu/qualification-worker.ts",
        "tests/fixtures/gpu/measurement-{page,worker,runtime,desktop}.ts",
        "tests/installer-symlinks-metadata-types.ts",
        "tests/fixtures/symlink-sizing-probe.ts",
        "tests/fixtures/interrupt-dom-consumer.ts",
        "scripts/browser-supervisor.ts",
        "scripts/threads-fixture-producer.test.ts",
        "scripts/c-threads-fixture-producer.test.ts",
        "tests/c-threads-packet-runner.ts",
        "tooling/check-network-rust.ts",
        "tests/{browser-navigation,storage,storage-lock,process-recycling,network,notification,notification-race,notification-fairness,publication,publication-cross-tab,filesystem-transport,search-executor,guest-watch}-browser-runner.ts",
        "tests/rooted-watch-browser{,-runner}.ts",
        "tests/fixtures/rooted-watch-{guest,fatal}-worker.ts",
        // The fairness runner bundles real traffic and relay-probe Worker entries.
        "tests/fixtures/notification-{traffic,probed,deadline}-worker.ts",
        "tests/search-executor-browser.ts",
        "search/{search,shard}-worker.ts",
        "tests/fixtures/search-fault-shard.ts",
        "tests/fixtures/search-count-worker.ts",
        "tests/filesystem-transport-browser{,-driver}.ts",
        // Phase 4 3-browser OPFS/IndexedDB/SAB/offline VFS qualification runner + bundled worker.
        "tests/vfs-browser-qualification-{runner,worker}.ts",
        "tests/fs-socket-browser-runner.ts",
        "tests/fixtures/filesystem-port-service.ts",
        "tests/interrupt-browser.ts",
        "tests/interrupt-admitted-browser-runner.ts",
        "tests/filesystem-{shutdown,ready-disposal}-browser-runner.ts",
        "tests/fixtures/filesystem-shutdown-{page,worker}.ts",
        "tests/fixtures/{browser-cell-clone,interrupt-browser-worker,preopen-node-host,startup-pool-worker}.ts",
        "tests/fixtures/wasi-command-host.ts",
        "tests/fixtures/opfs-close-{page,worker}.ts",
        "tests/opfs-range-browser-runner.ts",
        "tests/indexeddb-chunks-browser-runner.ts",
        "tests/indexeddb-chunks-browser.ts",
        "tests/workspace-vfs-read-browser.ts",
        "tests/fixtures/{diagnostic-public,start-failure-public}.ts",
        "tests/fixtures/private-authority-cases.ts",
        "tests/fixtures/preview-wire-headers-page.ts",
        "tests/persistent-authority-browser-runner.ts",
        "tests/owner-freeze-browser-runner.ts",
        "tests/workspace-continuity-browser-runner.ts",
        "tests/root-continuity-browser-runner.ts",
        "tests/fixtures/owner-freeze-{owner,guest}.ts",
        "tests/fixtures/persistent-authority-observer.ts",
        "tests/fixtures/publication-resident-{authority,guest}.ts",
        "tests/storage-lock-page.ts",
        "tests/storage-lock-browser.ts",
        "tests/storage-lock-recovery-worker.ts",
        "testing/storage-open-worker.ts",
        // The published storage runner is a command line entry; it bundles the page by path.
        "testing/page-runner/storage-page.ts",
        "tests/memory-group-browser{,-runner}.ts",
        "tests/multitab-browser{,-runner}.ts",
        "tests/multitab-freeze-worker.ts",
        // The multitab runner bundles the receipt page and its native checkpoint fault worker.
        "tests/fixtures/durable-write-{page,worker}.ts",
        "tests/fixtures/memory-group-worker.ts",
      ],
      project: [
        "*.ts",
        "{browser,core,fs,group,thread,proc,interrupt,search,scripts,tooling,tests,testing}/**/*.{ts,js}",
      ],
    },
  },
} satisfies KnipConfig;
