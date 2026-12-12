import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.ts"
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts"
import {
  ALLOCATION_REFERENCE_COMMIT as reference,
  requireAllocationReference,
} from "../tooling/prepare-allocation-reference.js"

function capture(
  root: string,
  fallback: string,
  agent = "desktop",
  fixture = fileURLToPath(new URL("./fixtures/default-allocation-capture.ts", import.meta.url)),
) {
  const result = spawnSync(process.execPath, [fixture, root, fallback, agent], {
    encoding: "utf8",
    timeout: 20000,
  })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout)
}
function multiset(capture: { events: { rawURL?: string }[] }) {
  return capture.events.map(({ rawURL: _rawURL, ...event }) => JSON.stringify(event)).toSorted()
}
function withoutIdleWorkers(expected: string[]) {
  for (const outcome of ["attempt", "success"]) {
    const idle = JSON.stringify({
      realm: "page-owned-javascript",
      purpose: "guest",
      constructor: "Worker",
      descriptor: { url: "guest-worker", options: { type: "module" } },
      outcome,
    })
    expect(expected.filter((event) => event === idle)).toHaveLength(3)
    expected.splice(expected.indexOf(idle), 2)
  }
  return expected
}
function withPublisherFilesystemWorker(expected: string[]) {
  const previous = '"url":"filesystem-worker","options":{"type":"module"}'
  expect(expected.filter((event) => event.includes(previous))).toHaveLength(2)
  return expected
    .map((event) =>
      event.replace(
        previous,
        '"url":"filesystem-worker","options":{"type":"module","name":"waffle-fs"}',
      ),
    )
    .toSorted()
}
function withExecutionObservation(expected: string[]) {
  const oldDirectory = '"initial":720928,"maximum":720928,"growable":false'
  expect(expected.filter((event) => event.includes(oldDirectory))).toHaveLength(2)
  // Each slot owns native return, its diagnostic, logical P/Q/kind, image admission, pgid/sid/execCommitted, STAMP_WITNESS, jobStop, jobStopAck, sigchldFlags, sigchldInfo, the arbiter, run state, filesystem context, memory size, controlling terminal, CPU counters and four secondary task ids.
  const directoryBytes = 32 + 1024 * (113 + START_DIAGNOSTIC_WORDS) * 8
  const events = expected.map((event) =>
    event.replace(
      oldDirectory,
      `"initial":${directoryBytes},"maximum":${directoryBytes},"growable":false`,
    ),
  )
  // Root lifetimes (connection, group, guest) plus page-ticketed spawned child lifetimes (group, guest).
  for (const purpose of ["connection", "group", "group", "guest", "guest"]) {
    for (const outcome of ["attempt", "success"])
      events.push(
        JSON.stringify({
          realm: "page-owned-javascript",
          purpose,
          constructor: "SharedArrayBuffer",
          descriptor: { initial: 16, maximum: 16, growable: false },
          outcome,
        }),
      )
  }
  events.sort()
  return events
}
/**
 * The page root spawns through the process owner: the owner's fault word, the root image's
 * request lane, the owner Worker and the owner's 68 KiB authority lane on the VFS kernel, all
 * made while the root is adopted.
 */
function withProcessOwner(expected: string[]) {
  const made = (constructor: string, descriptor: unknown) =>
    ["attempt", "success"].map((outcome) =>
      JSON.stringify({
        realm: "page-owned-javascript",
        purpose: "connection",
        constructor,
        descriptor,
        outcome,
      }),
    )
  return expected
    .concat(
      made("SharedArrayBuffer", { initial: 4, maximum: 4, growable: false }),
      made("SharedArrayBuffer", { initial: 16, maximum: 16, growable: false }),
      made("SharedArrayBuffer", { initial: 69632, maximum: 69632, growable: false }),
      made("Worker", {
        url: "process-owner-worker",
        options: { type: "module", name: "waffle-process-owner" },
      }),
    )
    .toSorted()
}
/**
 * Each image's owner request lane grows from 16 to 24 bytes: two Int32 words for the launch
 * attachment marker and the pipe-notice watermark (proc/owner/lane.ts).
 */
function withOwnerLaneWatermarks(expected: string[]) {
  const lane = '"initial":16,"maximum":16,"growable":false'
  const events = expected.slice()
  for (const purpose of ["connection", "group", "guest"])
    for (const outcome of ["attempt", "success"]) {
      const index = events.findIndex(
        (event) =>
          event.includes(`"purpose":"${purpose}"`) &&
          event.includes(lane) &&
          event.includes(`"outcome":"${outcome}"`),
      )
      expect(index).toBeGreaterThanOrEqual(0)
      events[index] = events[index]!.replace(lane, '"initial":24,"maximum":24,"growable":false')
    }
  events.sort()
  return events
}
/**
 * Each image's request area adds its body region, growable to the 128 KiB request limit, and
 * the process owner adds its 4-byte doorbell (proc/owner/lane.ts).
 */
function withOwnerRequestAreas(expected: string[]) {
  const made = (purpose: string, descriptor: unknown) =>
    ["attempt", "success"].map((outcome) =>
      JSON.stringify({
        realm: "page-owned-javascript",
        purpose,
        constructor: "SharedArrayBuffer",
        descriptor,
        outcome,
      }),
    )
  const body = { initial: 8192, maximum: 131072, growable: true }
  return expected
    .concat(
      made("connection", { initial: 8, maximum: 8, growable: false }),
      made("connection", body),
      made("group", body),
      made("guest", body),
      made("group", { initial: PARK_LANE_BYTES, maximum: PARK_LANE_BYTES, growable: false }),
      made("guest", { initial: PARK_LANE_BYTES, maximum: PARK_LANE_BYTES, growable: false }),
    )
    .toSorted()
}
/** Each of the two Worker images adds its bootstrap claim word (core/control/bootstrap-claim.ts). */
function withBootstrapClaims(expected: string[]) {
  const events = expected.slice()
  for (const purpose of ["group", "guest"])
    for (const outcome of ["attempt", "success"])
      events.push(
        JSON.stringify({
          realm: "page-owned-javascript",
          purpose,
          constructor: "SharedArrayBuffer",
          descriptor: { initial: 4, maximum: 4, growable: false },
          outcome,
        }),
      )
  events.sort()
  return events
}
/**
 * Each root's terminal output adds its 4-byte order word, which every Worker of the root maps
 * to keep their writes in order (browser/terminal-output.ts).
 */
function withTerminalOrderWords(expected: string[]) {
  const events = expected.slice()
  give(events, ["group", "guest"], { initial: 4, maximum: 4, growable: false })
  events.sort()
  return events
}
/** Nine reply words, four private futex-record words and one startup-revocation word replace the original five replies. */
function withGroupMemberCells(expected: string[]) {
  const oldReply = '"initial":20,"maximum":20,"growable":false'
  expect(expected.filter((event) => event.includes(oldReply))).toHaveLength(2)
  return expected
    .map((event) => event.replace(oldReply, '"initial":56,"maximum":56,"growable":false'))
    .toSorted()
}
/** Reused pipe registry cells: 65,536 cells replace 1,048,576 append-only ones. */
function withReusableRegistryCells(expected: string[]) {
  const oldRegistry = '"initial":2105360,"maximum":16785424,"growable":true'
  expect(expected.filter((event) => event.includes(oldRegistry))).toHaveLength(2)
  return expected
    .map((event) =>
      event.replace(oldRegistry, '"initial":1056784,"maximum":1056784,"growable":true'),
    )
    .toSorted()
}
type Descriptor = { initial: number; maximum: number; growable: boolean }
const outcomes = ["attempt", "success"] as const
function allocation(purpose: string, descriptor: Descriptor, outcome: string) {
  return JSON.stringify({
    realm: "page-owned-javascript",
    purpose,
    constructor: "SharedArrayBuffer",
    descriptor,
    outcome,
  })
}
const fixed = (bytes: number): Descriptor => ({ initial: bytes, maximum: bytes, growable: false })
function take(events: string[], purposes: readonly string[], descriptor: Descriptor) {
  for (const purpose of purposes)
    for (const outcome of outcomes) {
      const at = events.indexOf(allocation(purpose, descriptor, outcome))
      expect(at, `${purpose} ${JSON.stringify(descriptor)} ${outcome}`).toBeGreaterThanOrEqual(0)
      events.splice(at, 1)
    }
}
function give(events: string[], purposes: readonly string[], descriptor: Descriptor) {
  for (const purpose of purposes)
    for (const outcome of outcomes) events.push(allocation(purpose, descriptor, outcome))
}
/** Each adopted runtime root allocates the 4 KiB TTY readiness table and 64 group words together. */
function withRootTtyTables(expected: string[]) {
  const events = expected.slice()
  give(events, ["connection"], fixed(4096 + 64 * 8))
  events.sort()
  return events
}
/**
 * The VFS kernel Worker owns all filesystem state. Each page identity (the startup root, two
 * connections, a fork, a group and a guest) now allocates one fixed 68 KiB kernel lane and one
 * more revocation word. They replace the legacy connection buffer, request control, transport
 * signal and growable request arena (a 64 MiB arena after a fallback refusal). Startup adds the
 * 4096-slot owner-state table and drops the shared tree, lock table, 95 segment placeholders and
 * the 64 MiB storage root.
 */
function withKernelLanes(expected: string[], fallback: boolean) {
  const identities = ["startup", "connection", "connection", "fork", "group", "guest"]
  const events = expected.slice()
  take(events, identities, fixed(49156))
  take(events, ["startup", "connection", "fork", "group", "guest"], fixed(64))
  take(events, identities.slice(1), fixed(8))
  const arena = (event: string) => /"maximum":(2147479552|67108864),"growable":true/.test(event)
  expect(events.filter(arena)).toHaveLength(fallback ? 16 : 8)
  const placeholder = { initial: 0, maximum: 16 * 1024 * 1024, growable: true }
  for (let index = 0; index < 95; index++) take(events, ["startup"], placeholder)
  take(events, ["startup"], fixed(262144))
  take(events, ["startup"], fixed(32))
  take(events, ["startup"], fixed(64 * 1024 * 1024))
  const remaining = events.filter((event) => !arena(event))
  give(remaining, identities, fixed(69632))
  give(remaining, identities.slice(1), fixed(4))
  give(remaining, ["startup"], fixed(16384))
  remaining.sort()
  return remaining
}
/**
 * Each filesystem context identity adds its fixed 80 KiB shared descriptor slot table
 * (`VFS_SLOT_TABLE_BYTES`, 4,096 x 20 B slots with `SLOT_INCARNATION`) alongside its 68 KiB kernel lane.
 */
function withKernelSlotTables(expected: string[]) {
  const identities = ["startup", "connection", "connection", "fork", "group", "guest"]
  const events = expected.slice()
  give(events, identities, fixed(81920))
  events.sort()
  return events
}
for (const [mode, agent] of [
  ["normal", "desktop"],
  ["fallback", "desktop"],
  ["normal", "ios"],
] as const)
  test(`P7 PRE-IMPORT PAGE-OWNED JavaScript descriptors match the reference apart from approved storage, worker and process-control changes, ${mode}, ${agent} user agent`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-parity-reference-"))
    try {
      const repository =
        process.env.WAFFLE_PARITY_REFERENCE_GIT ?? resolve(import.meta.dir, "../../..")
      requireAllocationReference(repository)
      const archive = execFileSync("git", ["archive", reference, "packages/waffle"], {
        cwd: repository,
        maxBuffer: 32 * 1024 * 1024,
      })
      execFileSync("tar", ["-x", "-C", scratch], { input: archive })
      // The immutable historical runtime consumes source plans. Give that comparison its
      // own fixture; the candidate and all shipped callers use compiled images only.
      const baselineFixture = join(scratch, "allocation-baseline.ts")
      const fixtureSource = await readFile(
        new URL("./fixtures/default-allocation-capture.ts", import.meta.url),
        "utf8",
      )
      await writeFile(
        baselineFixture,
        fixtureSource
          .replace("groupPlan.shared", "groupInput")
          .replace("worker: pathToFileURL(", "workerUrl: pathToFileURL(")
          // The historical runtime defaulted to IndexedDB; select its in-memory filesystem.
          .replace("createRuntime()", 'createRuntime({ filesystem: { mode: "memory" } });')
          // The historical runtime spawned from the page synchronously, without a process owner
          // or the signal claim an owner channel names.
          .replace("signalClaim: SignalClaim.MAIN,", "")
          .replace(
            "processOwner: service.processOwner(rootTransport.pid),",
            "prepareSpawn: () => ({ data: { filesystem: active.filesystem.createIdentity() } }),",
          )
          .replace(
            '  const { publishHostSpawn } = await import(url("proc/owner/host-spawn.ts"))\n',
            "",
          )
          .replace("await publishHostSpawn(client, parent,", "client.spawn(parent,")
          .replace("await service.admitted(pid)", "")
          .replace(
            '"./memory-group-pie.js"',
            JSON.stringify(new URL("./fixtures/memory-group-pie.ts", import.meta.url).href),
          ),
      )
      const baseline = capture(join(scratch, "packages/waffle"), mode, "desktop", baselineFixture)
      const current = capture(
        process.env.WAFFLE_PARITY_CANDIDATE_ROOT ?? resolve(import.meta.dir, ".."),
        mode,
        agent,
      )
      const output = process.env.WAFFLE_PARITY_REPORT
      if (output)
        await writeFile(
          join(output, `P7-${mode}-${agent}.json`),
          JSON.stringify({ reference, baseline, current }, null, 2),
        )
      expect(current.boundary).toBe("PRE-IMPORT PAGE-OWNED JavaScript")
      expect(current.fixtures).toEqual(baseline.fixtures)
      expect(multiset(current)).toEqual(
        withTerminalOrderWords(
          withRootTtyTables(
            withKernelSlotTables(
              withOwnerRequestAreas(
                withOwnerLaneWatermarks(
                  withKernelLanes(
                    withProcessOwner(
                      withPublisherFilesystemWorker(
                        withReusableRegistryCells(
                          withGroupMemberCells(
                            withBootstrapClaims(
                              withExecutionObservation(withoutIdleWorkers(multiset(baseline))),
                            ),
                          ),
                        ),
                      ),
                    ),
                    mode === "fallback",
                  ),
                ),
              ),
            ),
          ),
        ),
      )
      // No page-owned startup construction is a growable buffer sized for a data segment.
      expect(
        multiset(current).filter((event) => event.includes('"maximum":16777216,"growable":true')),
      ).toEqual([])
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
    // A hang cap, not a speed limit: the reference archive and two captures take seconds
    // alone and much longer under full-suite load, past Bun's 5 s default.
  }, 120_000)
