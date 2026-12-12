/** Where a page fetches the stock thread fixture; each runner serves its verified bytes there. */
export const THREADS_FIXTURE_ROUTE = "/threads.wasm"

export const runtimeThreadCases = [
  "pair",
  "repeat",
  "nested",
  "join",
  "child-exit",
  "kill-start",
  "cpu",
  "wait32",
  "wait64",
] as const

export type RuntimeThreadCase = (typeof runtimeThreadCases)[number]

export const runtimeThreadRegressions = [
  "fd-read",
  "fd-write",
  "fatal-exit",
  "admission",
  "tid-boundaries",
  "growth",
  "overlapping-waits",
] as const

export type RuntimeThreadRegression = (typeof runtimeThreadRegressions)[number]
export type BrowserRuntimeThreadCase = RuntimeThreadCase | RuntimeThreadRegression

export function isRuntimeThreadCase(value: unknown): value is RuntimeThreadCase {
  return runtimeThreadCases.some((selected) => selected === value)
}

export function isRuntimeThreadRegression(value: unknown): value is RuntimeThreadRegression {
  return runtimeThreadRegressions.some((selected) => selected === value)
}

/** The cases the verified producer fixture runs; every other case is a generated module. */
export type StockThreadCase = "pair" | "repeat" | "nested"
export function stockThreadCase(selected: BrowserRuntimeThreadCase): selected is StockThreadCase {
  return selected === "pair" || selected === "repeat" || selected === "nested"
}

const KILLED_CASES: readonly BrowserRuntimeThreadCase[] = ["kill-start", "cpu", "wait32", "wait64"]
const SIGKILL = 9
const FATAL_EXIT_CODE = 23
const generatedOutputs: Partial<Record<BrowserRuntimeThreadCase, string>> = {
  join: "c",
  "fd-read": "012345",
  "fd-write": "C",
  admission: "A",
  growth: "ABC",
  "overlapping-waits": "W",
}

/** What a case writes to stdout. */
export function expectedRuntimeOutput(selected: BrowserRuntimeThreadCase): string {
  if (stockThreadCase(selected))
    return `threads-ok mode=${selected} main-static=1369948382 main-tls=901\n`
  return generatedOutputs[selected] ?? ""
}

/** How a case's process ends. */
export function expectedRuntimeExit(selected: BrowserRuntimeThreadCase) {
  if (KILLED_CASES.includes(selected)) return { kind: "signaled", code: SIGKILL } as const
  if (selected === "fatal-exit") return { kind: "exited", code: FATAL_EXIT_CODE } as const
  return { kind: "exited", code: 0 } as const
}
