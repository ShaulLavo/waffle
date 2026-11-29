import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.ts";
import {
  ALLOCATION_REFERENCE_COMMIT as reference,
  requireAllocationReference,
} from "../tooling/prepare-allocation-reference.js";

function capture(
  root: string,
  fallback: string,
  agent = "desktop",
  fixture = new URL("./fixtures/default-allocation-capture.ts", import.meta.url).pathname,
) {
  const result = spawnSync(process.execPath, [fixture, root, fallback, agent], {
    encoding: "utf8",
    timeout: 20000,
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}
function multiset(capture: { events: { rawURL?: string }[] }) {
  return capture.events.map(({ rawURL: _rawURL, ...event }) => JSON.stringify(event)).sort();
}
function withoutStorageRoot(value: Parameters<typeof multiset>[0], bytes: number) {
  const events = multiset(value);
  for (const outcome of ["attempt", "success"]) {
    const root = JSON.stringify({
      realm: "page-owned-javascript",
      purpose: "startup",
      constructor: "SharedArrayBuffer",
      descriptor: { initial: bytes, maximum: bytes, growable: false },
      outcome,
    });
    expect(events.filter((event) => event === root)).toHaveLength(1);
    events.splice(events.indexOf(root), 1);
  }
  return events;
}
/** An identity no longer constructs its 95 empty growable data segments. The filesystem owner
 * builds each fixed segment when a page in it is first needed, so startup declares none. */
function withoutEagerSegments(expected: string[]) {
  const segment = (outcome: string) =>
    JSON.stringify({
      realm: "page-owned-javascript",
      purpose: "startup",
      constructor: "SharedArrayBuffer",
      descriptor: { initial: 0, maximum: 16 * 1024 * 1024, growable: true },
      outcome,
    });
  const placeholders = [segment("attempt"), segment("success")];
  for (const placeholder of placeholders)
    expect(expected.filter((event) => event === placeholder)).toHaveLength(95);
  return expected.filter((event) => !placeholders.includes(event));
}
/** Private large inputs shrank the arena maximum and added one word to each request control. */
function withPrivateInputArena(expected: string[]) {
  return expected
    .map((event) =>
      event
        .replaceAll('"maximum":2147479552', '"maximum":134316032')
        .replaceAll(
          '"initial":64,"maximum":64,"growable":false',
          '"initial":72,"maximum":72,"growable":false',
        ),
    )
    .sort();
}
function withoutIdleWorkers(expected: string[]) {
  for (const outcome of ["attempt", "success"]) {
    const idle = JSON.stringify({
      realm: "page-owned-javascript",
      purpose: "guest",
      constructor: "Worker",
      descriptor: { url: "guest-worker", options: { type: "module" } },
      outcome,
    });
    expect(expected.filter((event) => event === idle)).toHaveLength(3);
    expected.splice(expected.indexOf(idle), 2);
  }
  return expected;
}
function withPublisherFilesystemWorker(expected: string[]) {
  const previous = '"url":"filesystem-worker","options":{"type":"module"}';
  expect(expected.filter((event) => event.includes(previous))).toHaveLength(2);
  return expected
    .map((event) =>
      event.replace(
        previous,
        '"url":"filesystem-worker","options":{"type":"module","name":"waffle-fs"}',
      ),
    )
    .sort();
}
function withExecutionObservation(expected: string[]) {
  const oldDirectory = '"initial":720928,"maximum":720928,"growable":false';
  expect(expected.filter((event) => event.includes(oldDirectory))).toHaveLength(2);
  // Each slot owns native return, its diagnostic, logical P/Q/kind and image admission.
  const directoryBytes = 32 + 1024 * (93 + START_DIAGNOSTIC_WORDS) * 8;
  const events = expected.map((event) =>
    event.replace(
      oldDirectory,
      `"initial":${directoryBytes},"maximum":${directoryBytes},"growable":false`,
    ),
  );
  for (const purpose of ["connection", "group", "guest"]) {
    for (const outcome of ["attempt", "success"])
      events.push(
        JSON.stringify({
          realm: "page-owned-javascript",
          purpose,
          constructor: "SharedArrayBuffer",
          descriptor: { initial: 16, maximum: 16, growable: false },
          outcome,
        }),
      );
  }
  return events.sort();
}
/** Nine reply words and four private futex-record words replace the original five replies. */
function withGroupMemberCells(expected: string[]) {
  const oldReply = '"initial":20,"maximum":20,"growable":false';
  expect(expected.filter((event) => event.includes(oldReply))).toHaveLength(2);
  return expected
    .map((event) => event.replace(oldReply, '"initial":52,"maximum":52,"growable":false'))
    .sort();
}
/** Reused pipe registry cells: 65,536 cells replace 1,048,576 append-only ones. */
function withReusableRegistryCells(expected: string[]) {
  const oldRegistry = '"initial":2105360,"maximum":16785424,"growable":true';
  expect(expected.filter((event) => event.includes(oldRegistry))).toHaveLength(2);
  return expected
    .map((event) =>
      event.replace(oldRegistry, '"initial":1056784,"maximum":1056784,"growable":true'),
    )
    .sort();
}
/** The filesystem signal carries a transport word beside its wake word: 8 bytes, not 4. */
function withTransportSignal(expected: string[]) {
  const word = '"initial":4,"maximum":4,"growable":false';
  return expected
    .flatMap((event, index) => {
      if (!event.includes(word) || !event.includes('"purpose":"startup"')) return [event];
      // The signal is the first one-word startup buffer each outcome records.
      const outcome = event.includes('"outcome":"attempt"') ? "attempt" : "success";
      const first = expected.findIndex(
        (other) =>
          other.includes(word) &&
          other.includes('"purpose":"startup"') &&
          other.includes(`"outcome":"${outcome}"`),
      );
      return [
        index === first ? event.replace(word, '"initial":8,"maximum":8,"growable":false') : event,
      ];
    })
    .sort();
}
for (const [mode, agent] of [
  ["normal", "desktop"],
  ["fallback", "desktop"],
  ["normal", "ios"],
] as const)
  test(`P7 PRE-IMPORT PAGE-OWNED JavaScript descriptors match the reference apart from approved storage, worker and process-control changes, ${mode}, ${agent} user agent`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-parity-reference-"));
    try {
      const repository =
        process.env.WAFFLE_PARITY_REFERENCE_GIT ?? resolve(import.meta.dir, "../../..");
      requireAllocationReference(repository);
      const archive = execFileSync("git", ["archive", reference, "packages/waffle"], {
        cwd: repository,
        maxBuffer: 32 * 1024 * 1024,
      });
      execFileSync("tar", ["-x", "-C", scratch], { input: archive });
      // The immutable historical runtime consumes source plans. Give that comparison its
      // own fixture; the candidate and all shipped callers use compiled images only.
      const baselineFixture = join(scratch, "allocation-baseline.ts");
      const fixtureSource = await readFile(
        new URL("./fixtures/default-allocation-capture.ts", import.meta.url),
        "utf8",
      );
      await writeFile(
        baselineFixture,
        fixtureSource
          .replace("groupPlan.shared", "groupInput")
          .replace("worker: pathToFileURL(", "workerUrl: pathToFileURL(")
          .replace(
            '"./memory-group-pie.js"',
            JSON.stringify(new URL("./fixtures/memory-group-pie.ts", import.meta.url).href),
          ),
      );
      const baseline = capture(join(scratch, "packages/waffle"), mode, "desktop", baselineFixture);
      const current = capture(
        process.env.WAFFLE_PARITY_CANDIDATE_ROOT ?? resolve(import.meta.dir, ".."),
        mode,
        agent,
      );
      const output = process.env.WAFFLE_PARITY_REPORT;
      if (output)
        await writeFile(
          join(output, `P7-${mode}-${agent}.json`),
          JSON.stringify({ reference, baseline, current }, null, 2),
        );
      expect(current.boundary).toBe("PRE-IMPORT PAGE-OWNED JavaScript");
      expect(current.fixtures).toEqual(baseline.fixtures);
      expect(withoutStorageRoot(current, 33_813_544)).toEqual(
        withPublisherFilesystemWorker(
          withTransportSignal(
            withReusableRegistryCells(
              withGroupMemberCells(
                withExecutionObservation(
                  withPrivateInputArena(
                    withoutIdleWorkers(
                      withoutEagerSegments(withoutStorageRoot(baseline, 64 * 1024 * 1024)),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      // No page-owned startup construction is a growable buffer sized for a data segment.
      expect(
        multiset(current).filter((event) => event.includes('"maximum":16777216,"growable":true')),
      ).toEqual([]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    // A hang cap, not a speed limit: the reference archive and two captures take seconds
    // alone and much longer under full-suite load, past Bun's 5 s default.
  }, 120_000);
