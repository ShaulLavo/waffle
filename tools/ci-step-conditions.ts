// Which `if:` clauses are known to hold while a CI step runs. A condition splits into its top-level
// `&&` clauses only when it has no top-level `||`; otherwise it stays one clause that implies only
// itself. Implication comes from two places the workflow states: the artifacts job's selection,
// which computes some outputs as `any` over others, and `steps.<id>.outcome == 'success'`, which
// means that earlier step's own condition held.
import { record, text } from "./ci-step-launches.ts"

const SELECTED_OUTPUT = /^needs\.artifacts\.outputs\.(\w+) == 'true'$/
const STEP_SUCCEEDED = /^steps\.([\w-]+)\.(?:outcome|conclusion) == 'success'$/
const SELECTION_ANY = /^ *(\w+)=\$\(any((?: "\$\w+")+)\)$/gm
const SELECT_OUTPUT = /^\$\{\{ steps\.select\.outputs\.(\w+) \}\}$/

/** Status functions that let a step run after an earlier step failed, or after cancellation. */
export const STATUS_FUNCTION = /\b(?:always|failure|cancelled)\(\s*\)/

function expression(condition: unknown): string {
  const source = text(condition).replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1")
  return source.replaceAll(/\s+/g, " ").trim()
}

/** Splits `source` on `operator` outside parentheses and single-quoted strings. */
function splitTopLevel(source: string, operator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  let quoted = false
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === "'") quoted = !quoted
    else if (quoted) continue
    else if (char === "(") depth++
    else if (char === ")") depth--
    else if (depth === 0 && source.startsWith(operator, index)) {
      parts.push(source.slice(start, index).trim())
      start = index + operator.length
    }
  }
  return parts.concat(source.slice(start).trim())
}

/** `source` without one pair of parentheses that encloses all of it. */
function withoutEnclosingParentheses(source: string): string {
  if (!source.startsWith("(") || !source.endsWith(")")) return source
  let depth = 0
  let quoted = false
  for (let index = 0; index < source.length - 1; index++) {
    const char = source[index]
    if (char === "'") quoted = !quoted
    else if (quoted) continue
    else if (char === "(") depth++
    else if (char === ")") depth--
    if (depth === 0) return source
  }
  return withoutEnclosingParentheses(source.slice(1, -1).trim())
}

/** The `&&` clauses of a condition; a condition with a top-level `||` is one clause. */
export function clauses(condition: unknown): string[] {
  const source = withoutEnclosingParentheses(expression(condition))
  if (source === "") return []
  if (splitTopLevel(source, "||").length > 1) return [source]
  const parts = splitTopLevel(source, "&&")
  return parts.length === 1 ? parts : parts.flatMap((part) => clauses(part))
}

/** Per selected output, the outputs it implies through the artifacts job's `any` lines. */
export function selectionImplications(jobs: Record<string, unknown>): Map<string, Set<string>> {
  const artifacts = record(jobs.artifacts)
  const steps = Array.isArray(artifacts.steps) ? artifacts.steps.map(record) : []
  const select = steps.find((step) => step.id === "select")
  if (select === undefined) throw new Error("The artifacts job has no select step")
  const outputs = new Map<string, string>()
  for (const [output, value] of Object.entries(record(artifacts.outputs))) {
    const variable = SELECT_OUTPUT.exec(text(value))?.[1]
    if (variable !== undefined) outputs.set(variable, output)
  }
  const direct = new Map<string, string[]>()
  for (const [, target, sources] of text(select.run).matchAll(SELECTION_ANY)) {
    for (const [, source] of sources!.matchAll(/"\$(\w+)"/g)) {
      direct.set(source!, (direct.get(source!) ?? []).concat(target!))
    }
  }
  return new Map(
    Array.from(outputs, ([variable, output]) => [output, implied(variable, outputs, direct)]),
  )
}

function implied(start: string, outputs: Map<string, string>, direct: Map<string, string[]>) {
  const found = new Set<string>()
  const seen = new Set<string>()
  const pending = [start]
  for (let variable = pending.pop(); variable !== undefined; variable = pending.pop()) {
    if (seen.has(variable)) continue
    seen.add(variable)
    const output = outputs.get(variable)
    if (output !== undefined) found.add(output)
    pending.push(...(direct.get(variable) ?? []))
  }
  return found
}

/**
 * Every clause known to hold while the step at `index` runs: its job's, its own `conditions`, and
 * what those imply. `steps` are the job's top-level steps, which `steps.<id>` refers to.
 */
export function knownClauses(
  implications: ReadonlyMap<string, ReadonlySet<string>>,
  job: Record<string, unknown>,
  steps: readonly Record<string, unknown>[],
  index: number,
  conditions: readonly unknown[],
): Set<string> {
  const known = new Set<string>()
  const pending = clauses(job.if).concat(conditions.flatMap((condition) => clauses(condition)))
  for (let clause = pending.pop(); clause !== undefined; clause = pending.pop()) {
    if (known.has(clause)) continue
    known.add(clause)
    const output = SELECTED_OUTPUT.exec(clause)?.[1]
    for (const name of implications.get(output ?? "") ?? []) {
      pending.push(`needs.artifacts.outputs.${name} == 'true'`)
    }
    const succeeded = STEP_SUCCEEDED.exec(clause)?.[1]
    const before = steps.slice(0, index).find((step) => step.id === succeeded)
    if (before) pending.push(...clauses(before.if))
  }
  return known
}

/** Whether a step with these conditions may run after an earlier step failed or was cancelled. */
export function runsAfterFailure(
  job: Record<string, unknown>,
  conditions: readonly unknown[],
): boolean {
  return [job.if]
    .concat(conditions)
    .some((condition) => STATUS_FUNCTION.test(expression(condition)))
}
