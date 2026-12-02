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
} as const;

export function encodeU64Key(tag: number, id: bigint): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = tag;
  new DataView(out.buffer).setBigUint64(1, id, false);
  return out;
}

export function decodeU64Key(key: Uint8Array): bigint {
  return new DataView(key.buffer, key.byteOffset, key.byteLength).getBigUint64(1, false);
}

export function encodeDirEntryKey(dirIno: bigint, name: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + 8 + 4 + name.byteLength);
  const view = new DataView(out.buffer);
  out[0] = KeyTag.DIR_ENTRY;
  view.setBigUint64(1, dirIno, false);
  view.setUint32(9, name.byteLength, false);
  out.set(name, 13);
  return out;
}

export function encodeDirEntryPrefix(dirIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.DIR_ENTRY, dirIno);
}

export function decodeDirEntryName(key: Uint8Array): Uint8Array {
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const len = view.getUint32(9, false);
  return key.slice(13, 13 + len);
}

export function encodeFileBlockKey(ino: bigint, logicalPage: bigint): Uint8Array {
  const out = new Uint8Array(17);
  const view = new DataView(out.buffer);
  out[0] = KeyTag.FILE_BLOCK;
  view.setBigUint64(1, ino, false);
  view.setBigUint64(9, logicalPage, false);
  return out;
}

export function encodeFileBlockPrefix(ino: bigint): Uint8Array {
  return encodeU64Key(KeyTag.FILE_BLOCK, ino);
}

export function decodeFileBlockPage(key: Uint8Array): bigint {
  return new DataView(key.buffer, key.byteOffset, key.byteLength).getBigUint64(9, false);
}

export function encodeReverseLinkKey(
  childIno: bigint,
  parentIno: bigint,
  name: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(1 + 8 + 8 + 4 + name.byteLength);
  const view = new DataView(out.buffer);
  out[0] = KeyTag.REVERSE_LINK;
  view.setBigUint64(1, childIno, false);
  view.setBigUint64(9, parentIno, false);
  view.setUint32(17, name.byteLength, false);
  out.set(name, 21);
  return out;
}

export function encodeReverseLinkPrefix(childIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.REVERSE_LINK, childIno);
}

export function decodeReverseLinkKey(key: Uint8Array): {
  readonly parentIno: bigint;
  readonly name: Uint8Array;
} {
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const parentIno = view.getBigUint64(9, false);
  const len = view.getUint32(17, false);
  return { parentIno, name: key.slice(21, 21 + len) };
}

export function encodeBytesKey(tag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + 4 + payload.byteLength);
  out[0] = tag;
  new DataView(out.buffer).setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

export function hasKeyPrefix(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (key[i] !== prefix[i]) return false;
  }
  return true;
}
