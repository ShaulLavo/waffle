/**
 * The causes and aggregate members under an error, one line each and indented by depth. A
 * browser console's text form of an Error shows only its own name and message, so a report that
 * must survive as text (test logs, CI) appends these lines. Returns "" when there are none.
 */
export function describeErrorCauses(error: unknown): string {
  const lines: string[] = [];
  appendCauses(error, 1, new Set(), lines);
  return lines.join("\n");
}

const MAX_DEPTH = 8;

function appendCauses(error: unknown, depth: number, seen: Set<unknown>, lines: string[]): void {
  if (!(error instanceof Error) || seen.has(error) || depth > MAX_DEPTH) return;
  seen.add(error);
  const indent = "  ".repeat(depth);
  if (error instanceof AggregateError) {
    for (const member of error.errors) appendLine(member, `${indent}- `, depth, seen, lines);
  }
  if (error.cause !== undefined) appendLine(error.cause, `${indent}caused by `, depth, seen, lines);
}

function appendLine(
  error: unknown,
  prefix: string,
  depth: number,
  seen: Set<unknown>,
  lines: string[],
): void {
  lines.push(`${prefix}${String(error)}`);
  appendCauses(error, depth + 1, seen, lines);
}
