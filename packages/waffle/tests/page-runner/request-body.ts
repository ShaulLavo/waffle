/** A fetch init's body as text. The reporter posts JSON strings; an absent body reads as empty. */
export function bodyText(init: RequestInit | undefined): string {
  const body = init?.body
  if (body === undefined || body === null) return ""
  if (typeof body !== "string") throw new TypeError("expected a string request body")
  return body
}
