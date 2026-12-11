import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { TestVfs } from "./vfs-test-fs.js"
import {
  ATIM,
  ATIME,
  MTIM,
  MTIME,
  fileTimeScenarios,
  fileTimesGuest,
  type FileTimeScenario,
  type Window,
} from "./fixtures/file-times-guest.js"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

function seeded(backend: "tmpfs" | "diskfs" = "tmpfs"): TestVfs {
  const fs = new TestVfs({ backend })
  cleanup.push(() => fs.close())
  fs.writeFile("/file", "abc")
  fs.mkdirp("/dir")
  return fs
}

/** What a scenario returns; the worker runs the same scenario and posts its result back. */
type ScenarioResult<S extends FileTimeScenario> = ReturnType<(typeof fileTimeScenarios)[S]>
type ScenarioRunner = <S extends FileTimeScenario>(scenario: S) => Promise<ScenarioResult<S>>
/** The scenarios keyed so that indexing with a generic name keeps that scenario's result type. */
const scenarios: {
  [S in FileTimeScenario]: (fs: Parameters<(typeof fileTimeScenarios)[S]>[0]) => ScenarioResult<S>
} = fileTimeScenarios

async function inWorker<S extends FileTimeScenario>(scenario: S): Promise<ScenarioResult<S>> {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanup.push(() => page.dispose())
  await page.writeFile("/file", "abc")
  await page.mkdirp("/dir")
  const connection = page.fork()
  const worker = new Worker(new URL("./fixtures/file-times-worker.ts", import.meta.url).href)
  cleanup.push(() => worker.terminate())
  const reply = new Promise<{ value?: unknown; error?: string }>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = reject
  })
  worker.postMessage({ connection, scenario }, [connection.port])
  const { value, error } = await reply
  if (error) throw new Error(error)
  return value as ScenarioResult<S>
}

const runners: [string, ScenarioRunner][] = [
  ["tmpfs", async (scenario) => scenarios[scenario](seeded())],
  ["diskfs", async (scenario) => scenarios[scenario](seeded("diskfs"))],
  ["shared worker", inWorker],
]

function within(time: bigint, window: Window): void {
  expect(time).toBeGreaterThanOrEqual(window.from)
  expect(time).toBeLessThanOrEqual(window.to)
}

for (const [name, run] of runners) {
  test(`${name}: setting both times keeps every nanosecond and moves ctime`, async () => {
    const seen = await run("both")
    for (const { before, set, after } of seen) {
      expect(set.result).toBe(0)
      expect(after.atime).toBe(ATIME)
      expect(after.mtime).toBe(MTIME)
      within(after.ctime, set)
      expect(after.ctime).toBeGreaterThanOrEqual(before.ctime)
    }
  })

  test(`${name}: each time can be set alone and the other stays`, async () => {
    const seen = await run("alone")
    expect(seen.errnos).toEqual([0, 0, 0, 0, 0])
    expect(seen.pathAtime).toMatchObject({ atime: ATIME + 1n, mtime: MTIME })
    expect(seen.pathMtime).toMatchObject({ atime: ATIME + 1n, mtime: MTIME + 1n })
    expect(seen.fdAtime).toMatchObject({ atime: ATIME + 2n, mtime: MTIME + 1n })
    expect(seen.fdMtime).toMatchObject({ atime: ATIME + 2n, mtime: MTIME + 2n })
  })

  test(`${name}: NOW flags take the clock and leave the other time`, async () => {
    const seen = await run("now")
    expect(seen.errnos).toEqual([0])
    expect(seen.mtimeNow.result).toBe(0)
    expect(seen.afterMtime.atime).toBe(ATIME)
    within(seen.afterMtime.mtime, seen.mtimeNow)
    expect(seen.atimeNow.result).toBe(0)
    within(seen.afterAtime.atime, seen.atimeNow)
    expect(seen.afterAtime.mtime).toBe(seen.afterMtime.mtime)
  })

  test(`${name}: a time with its NOW flag is EINVAL; no time selected changes nothing`, async () => {
    const seen = await run("invalid")
    expect(seen.set).toBe(0)
    expect(seen.errnos).toEqual([28, 28, 28, 0])
    expect(seen.after).toEqual(seen.before)
  })

  test(`${name}: the largest WASI time round trips`, async () => {
    const seen = await run("largest")
    expect(seen.errno).toBe(0)
    expect(seen.after).toMatchObject({
      atime: 0xffff_ffff_ffff_ffffn,
      mtime: 0xffff_ffff_ffff_fffen,
    })
  })
}

for (const backend of ["tmpfs", "diskfs"] as const) {
  test(`${backend}: writes and truncation set mtime and ctime together and leave atime`, () => {
    const fs = seeded(backend)
    const h = fileTimesGuest(fs)
    cleanup.push(() => h.dispose())
    expect(h.setPathTimes("file", ATIME, MTIME, ATIM | MTIM)).toBe(0)
    const handle = fs.lookupHandle("/file")
    if (handle === undefined) throw new Error("missing file")
    const from = BigInt(Date.now()) * 1_000_000n
    fs.writeFile("/file", new Uint8Array([1]))
    let times = h.pathTimes("file")
    expect(times.atime).toBe(ATIME)
    expect(times.ctime).toBe(times.mtime)
    expect(times.mtime).toBeGreaterThanOrEqual(from)
    expect(h.setPathTimes("file", ATIME, MTIME, ATIM | MTIM)).toBe(0)
    expect(fs.resize(handle, 0n, true)).toBe(0)
    times = h.pathTimes("file")
    expect(times.atime).toBe(ATIME)
    expect(times.ctime).toBe(times.mtime)
    expect(times.mtime).toBeGreaterThanOrEqual(from)
  })

  test(`${backend}: mode and name changes preserve atime and mtime`, () => {
    const fs = seeded(backend)
    const h = fileTimesGuest(fs)
    cleanup.push(() => h.dispose())
    expect(h.setPathTimes("file", ATIME, MTIME, ATIM | MTIM)).toBe(0)
    const handle = fs.lookupHandle("/file")
    if (handle === undefined) throw new Error("missing file")
    expect(fs.setMode(handle, 0o600)).toBe(0)
    expect(fs.rename(fs.resolveAbsolute("/file"), fs.resolveAbsolute("/dir/file"))).toBe(0)
    expect(h.pathTimes("dir/file")).toMatchObject({ atime: ATIME, mtime: MTIME })
  })

  test(`${backend}: the owner sets times on a read-only file`, () => {
    const fs = seeded(backend)
    const h = fileTimesGuest(fs)
    cleanup.push(() => h.dispose())
    const handle = fs.lookupHandle("/file")
    if (handle === undefined) throw new Error("missing file")
    expect(fs.setMode(handle, 0o400)).toBe(0)
    expect(h.setPathTimes("file", ATIME, MTIME, ATIM | MTIM)).toBe(0)
    expect(h.pathTimes("file")).toMatchObject({ atime: ATIME, mtime: MTIME })
  })
}

test("VFS rejects times outside WASI's unsigned range", async () => {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanup.push(() => page.dispose())
  await page.writeFile("/file", "abc")
  const fs = new VfsRuntimeClient(page.fork())
  cleanup.push(() => fs.dispose())
  const path = fs.resolve(fs.preopen("/"), "file")
  if (typeof path === "number" || path.node === undefined) throw new Error("missing file")
  expect(fs.setTimes(path.node, -1n, null)).toBe(28)
  expect(fs.setTimes(path.node, null, 1n << 64n)).toBe(28)
})
