/** Diagnostic text for a thrown or reported value whose type the test does not know. */
export function describeValue(value: unknown): string {
  if (value instanceof Error) return String(value)
  switch (typeof value) {
    case "string":
      return value
    case "number":
    case "bigint":
    case "boolean":
    case "symbol":
    case "undefined":
      return String(value)
    case "function":
      return `[function ${value.name}]`
    case "object":
      return value === null ? "null" : objectText(value)
  }
}

function objectText(value: object): string {
  try {
    // `undefined` when `toJSON` returns no JSON value.
    const text: string | undefined = JSON.stringify(value)
    return text ?? Object.prototype.toString.call(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}
