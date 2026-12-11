import { expect, test } from "bun:test"
import { omittedOr } from "../core/control/omitted.js"
import { checkedProcessCwd } from "../proc/types.js"
import { checkedWorkspaceMetadata } from "../vfs/public/workspace-metadata.js"

// Host options default only when omitted. A `null` from an untyped caller is not an omission:
// it reaches validation, which refuses it, where `??` would have defaulted it silently.

test("an omitted value takes the fallback; null and falsy values are kept", () => {
  expect(omittedOr(undefined, "/")).toBe("/")
  expect(omittedOr<string | null, string>(null, "/")).toBeNull()
  expect(omittedOr(0, 7)).toBe(0)
  expect(omittedOr("", "/")).toBe("")
})

test("a null cwd or metadata bag reaches validation instead of defaulting", () => {
  expect(checkedProcessCwd(omittedOr(undefined, "/"))).toBe("/")
  expect(() => checkedProcessCwd(omittedOr<string | null, string>(null, "/"))).toThrow()
  expect(() => checkedWorkspaceMetadata(omittedOr<object | null, object>(null, {}))).toThrow()
})
