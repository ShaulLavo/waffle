import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { afterEach, expect, test } from "bun:test"
import { TestVfs } from "./vfs-test-fs.js"
import {
  decodePathBytes,
  encodePathBytes,
  isCanonicalPath,
  pathByteLength,
  writePathBytes,
} from "../core/path-bytes.js"

const filesystems: TestVfs[] = []
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close()
})

test("path bytes distinguish invalid bytes, valid scalars, BOM and UTF-8 boundary sequences", () => {
  const examples = [
    [[0x80, 0x81, 0xef, 0xbf, 0xbd], "\udc80\udc81\ufffd"],
    [[0xef, 0xbb, 0xbf, 0x2f, 0x7f], "\ufeff/\u007f"],
    [[0xc2, 0x80, 0xdf, 0xbf, 0xe0, 0xa0, 0x80, 0xed, 0x9f, 0xbf], "\u0080\u07ff\u0800\ud7ff"],
    [[0xf0, 0x90, 0x82, 0x80, 0xf4, 0x8f, 0xbf, 0xbf], "\u{10080}\u{10ffff}"],
    [[0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xe0, 0x80], "\udced\udca0\udc80\udcc0\udcaf\udce0\udc80"],
    [[0xf4, 0x90, 0x80, 0x80, 0xf0, 0x80, 0xc2, 0xa2], "\udcf4\udc90\udc80\udc80\udcf0\udc80¢"],
  ] as const
  for (const [values, path] of examples) {
    const bytes = Uint8Array.from(values)
    expect(decodePathBytes(bytes)).toBe(path)
    expect(isCanonicalPath(path)).toBe(true)
    expect(pathByteLength(path)).toBe(bytes.length)
    expect(encodePathBytes(path)).toEqual(bytes)
    for (let capacity = 0; capacity <= bytes.length; capacity++) {
      const prefix = new Uint8Array(capacity)
      expect(writePathBytes(path, prefix)).toBe(capacity)
      expect(prefix).toEqual(bytes.slice(0, capacity))
    }
  }
})

test("every two-byte input has a lossless round trip", () => {
  const bytes = new Uint8Array(2)
  const output = new Uint8Array(2)
  for (let pair = 0; pair <= 0xffff; pair++) {
    bytes[0] = pair >> 8
    bytes[1] = pair & 0xff
    const path = decodePathBytes(bytes)
    if (writePathBytes(path, output) !== 2 || output[0] !== bytes[0] || output[1] !== bytes[1])
      throw new Error(`path byte round trip failed for ${pair.toString(16)}`)
  }
})

test("arbitrary path bytes round-trip and bounded writes preserve exactly the prefix", () => {
  const bytes = fc.uint8Array({ maxLength: 256, size: "max" })
  fc.assert(
    fc.property(bytes, fc.integer({ min: 0, max: 256 }), (input, capacity) => {
      const path = decodePathBytes(input)
      expect(isCanonicalPath(path)).toBe(true)
      expect(pathByteLength(path)).toBe(input.length)
      expect(encodePathBytes(path)).toEqual(input)
      const output = new Uint8Array(capacity).fill(0xa5)
      const prefix = input.subarray(0, capacity)
      const expected = output.slice()
      expected.set(prefix)
      expect(writePathBytes(path, output)).toBe(prefix.length)
      expect(output).toEqual(expected)
    }),
    { seed: 0xb17e, numRuns: 256 },
  )
})

test("filesystem string ingress rejects alternate escape spellings before mutating", () => {
  const fs = new TestVfs()
  filesystems.push(fs)
  fs.writeFile("/é", "existing")
  const alternate = "\udcc3\udca9"
  for (const invalid of [
    alternate,
    "\udcef\udcbf\udcbd",
    "\udcf0\udc9f\udc99\udc82",
    "\ud800",
    "\udc7f",
  ]) {
    expect(isCanonicalPath(invalid)).toBe(false)
    expect(() => fs.resolveAbsolute(`/${invalid}`)).toThrow(expect.objectContaining({ errno: 28 }))
    expect(() => fs.mkdirp(`/new/${invalid}`)).toThrow(expect.objectContaining({ errno: 28 }))
    expect(() => fs.writeFile(`/new/${invalid}`, "alternate")).toThrow(
      expect.objectContaining({ errno: 28 }),
    )
  }
  const resolved = fs.resolveAbsolute("/link")
  if (typeof resolved === "number") throw new Error("could not resolve link parent")
  expect(fs.symlink(resolved, alternate)).toBe(28)
  expect(fs.create({ ...resolved, name: alternate }, "file")).toEqual({ error: 28 })
  expect(new TextDecoder().decode(fs.readFile("/é"))).toBe("existing")
  expect(fs.lookup("/link", false)).toBeUndefined()
  expect(fs.lookup("/new")).toBeUndefined()
})

test("raw-byte names survive VFS transport", () => {
  const fs = new TestVfs()
  filesystems.push(fs)
  const rawName = decodePathBytes(Uint8Array.of(0x80, 0x81))
  fs.writeFile(`/${rawName}`, "value")
  expect(new TextDecoder().decode(fs.readFile(`/${rawName}`))).toBe("value")
})
