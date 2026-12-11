// Canonical big-endian fixed-width numeric + length-delimited byte key codecs (Spec Section 6).
// Unsigned lexicographic comparison never collides across namespaces or variable-length names.

export const KeyTag = {
  INODE: 1,
  DIR_ENTRY: 2,
  FILE_BLOCK: 3,
  REVERSE_LINK: 4,
  ORPHAN: 5,
  STAGE: 6,
  RETIRING_TREE: 7,
  RECEIPT: 8,
  EXTENT: 9,
  FREE_INTERVAL: 10,
  RESERVED_INTERVAL: 11,
} as const

// Every key starts with its tag byte. The offsets below are from the start of the key.
const TAG_BYTES = 1
const ID_BYTES = BigUint64Array.BYTES_PER_ELEMENT
const LENGTH_BYTES = Uint32Array.BYTES_PER_ELEMENT
const ID_OFFSET = TAG_BYTES
const U64_KEY_BYTES = ID_OFFSET + ID_BYTES
const DIR_NAME_LENGTH_OFFSET = U64_KEY_BYTES
const DIR_NAME_OFFSET = DIR_NAME_LENGTH_OFFSET + LENGTH_BYTES
const BLOCK_PAGE_OFFSET = U64_KEY_BYTES
const BLOCK_KEY_BYTES = BLOCK_PAGE_OFFSET + ID_BYTES
const LINK_PARENT_OFFSET = U64_KEY_BYTES
const LINK_NAME_LENGTH_OFFSET = LINK_PARENT_OFFSET + ID_BYTES
const LINK_NAME_OFFSET = LINK_NAME_LENGTH_OFFSET + LENGTH_BYTES
const BYTES_LENGTH_OFFSET = TAG_BYTES
const BYTES_PAYLOAD_OFFSET = BYTES_LENGTH_OFFSET + LENGTH_BYTES

export function encodeU64Key(tag: number, id: bigint): Uint8Array {
  const out = new Uint8Array(U64_KEY_BYTES)
  out[0] = tag
  new DataView(out.buffer).setBigUint64(ID_OFFSET, id, false)
  return out
}

export function decodeU64Key(key: Uint8Array): bigint {
  return new DataView(key.buffer, key.byteOffset, key.byteLength).getBigUint64(ID_OFFSET, false)
}

export function encodeDirEntryKey(dirIno: bigint, name: Uint8Array): Uint8Array {
  const out = new Uint8Array(DIR_NAME_OFFSET + name.byteLength)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.DIR_ENTRY
  view.setBigUint64(ID_OFFSET, dirIno, false)
  view.setUint32(DIR_NAME_LENGTH_OFFSET, name.byteLength, false)
  out.set(name, DIR_NAME_OFFSET)
  return out
}

export function encodeDirEntryPrefix(dirIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.DIR_ENTRY, dirIno)
}

export function decodeDirEntryName(key: Uint8Array): Uint8Array {
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength)
  const len = view.getUint32(DIR_NAME_LENGTH_OFFSET, false)
  return key.slice(DIR_NAME_OFFSET, DIR_NAME_OFFSET + len)
}

export function encodeFileBlockKey(ino: bigint, logicalPage: bigint): Uint8Array {
  const out = new Uint8Array(BLOCK_KEY_BYTES)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.FILE_BLOCK
  view.setBigUint64(ID_OFFSET, ino, false)
  view.setBigUint64(BLOCK_PAGE_OFFSET, logicalPage, false)
  return out
}

export function encodeFileBlockPrefix(ino: bigint): Uint8Array {
  return encodeU64Key(KeyTag.FILE_BLOCK, ino)
}

export function decodeFileBlockPage(key: Uint8Array): bigint {
  return new DataView(key.buffer, key.byteOffset, key.byteLength).getBigUint64(
    BLOCK_PAGE_OFFSET,
    false,
  )
}

export function encodeReverseLinkKey(
  childIno: bigint,
  parentIno: bigint,
  name: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(LINK_NAME_OFFSET + name.byteLength)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.REVERSE_LINK
  view.setBigUint64(ID_OFFSET, childIno, false)
  view.setBigUint64(LINK_PARENT_OFFSET, parentIno, false)
  view.setUint32(LINK_NAME_LENGTH_OFFSET, name.byteLength, false)
  out.set(name, LINK_NAME_OFFSET)
  return out
}

export function encodeReverseLinkPrefix(childIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.REVERSE_LINK, childIno)
}

export function decodeReverseLinkKey(key: Uint8Array): {
  readonly parentIno: bigint
  readonly name: Uint8Array
} {
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength)
  const parentIno = view.getBigUint64(LINK_PARENT_OFFSET, false)
  const len = view.getUint32(LINK_NAME_LENGTH_OFFSET, false)
  return { parentIno, name: key.slice(LINK_NAME_OFFSET, LINK_NAME_OFFSET + len) }
}

export function encodeBytesKey(tag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(BYTES_PAYLOAD_OFFSET + payload.byteLength)
  out[0] = tag
  new DataView(out.buffer).setUint32(BYTES_LENGTH_OFFSET, payload.byteLength, false)
  out.set(payload, BYTES_PAYLOAD_OFFSET)
  return out
}

export function hasKeyPrefix(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.byteLength < prefix.byteLength) return false
  for (let i = 0; i < prefix.byteLength; i++) {
    if (key[i] !== prefix[i]) return false
  }
  return true
}
