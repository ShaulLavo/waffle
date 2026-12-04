/**
 * Native `wildmatch` (wildmatch.c, Git v2.56.0) over bytes, as Git matches attribute and ignore
 * patterns: `?` and a bracket match one byte, so a UTF-8 character is several. `pathname` is
 * WM_PATHNAME, where `*`, `?` and brackets never match `/` and `**` spans directories. Classes
 * use Git's ASCII-only ctype (`sane-ctype.h`). Case folding (`core.ignoreCase`) is not supported.
 */
export function wildmatch(pattern: Uint8Array, text: Uint8Array, pathname: boolean): boolean {
  return dowild({ pattern, text, pathname }, 0, 0) === MATCH;
}

const MATCH = 0;
const NO_MATCH = 1;
const ABORT_ALL = -1;
const ABORT_TO_STARSTAR = -2;

const STAR = 0x2a;
const QUESTION = 0x3f;
const BACKSLASH = 0x5c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const SLASH = 0x2f;
const DASH = 0x2d;
const COLON = 0x3a;
const BANG = 0x21;
const CARET = 0x5e;

interface Match {
  readonly pattern: Uint8Array;
  readonly text: Uint8Array;
  readonly pathname: boolean;
}

/** The byte at `index`, or 0 past the end, as a C string reads. */
function at(bytes: Uint8Array, index: number) {
  return index < bytes.length ? bytes[index]! : 0;
}

/**
 * `dowild` with the pattern starting at `start`: each step consumes one pattern item and one text
 * byte. Like native, a recursive call starts the pattern where it resumes, which decides whether
 * a `**` opens it.
 */
function dowild(match: Match, start: number, textFrom: number): number {
  const { pattern, text } = match;
  let p = start;
  let t = textFrom;
  for (; at(pattern, p) !== 0; t++, p++) {
    const step = item(match, start, p, t);
    if (typeof step === "number") return step;
    p = step.p;
    t = step.t;
  }
  return at(text, t) ? NO_MATCH : MATCH;
}

/** One pattern item at `p` against the text at `t`: a result, or where the loop continues. */
function item(match: Match, start: number, p: number, t: number): number | { p: number; t: number } {
  const { pattern, text, pathname } = match;
  const character = pattern[p]!;
  const byte = at(text, t);
  if (byte === 0 && character !== STAR) return ABORT_ALL;
  if (character === STAR) return star(match, start, p, t);
  if (character === QUESTION) return pathname && byte === SLASH ? NO_MATCH : { p, t };
  if (character === OPEN) {
    const result = bracket(pattern, p, byte, pathname);
    return "end" in result ? { p: result.end, t } : result.result;
  }
  const literal = character === BACKSLASH ? at(pattern, ++p) : character;
  return byte === literal ? { p, t } : NO_MATCH;
}

/** A run of `*` at `p`. */
function star(match: Match, start: number, p: number, t: number): number | { p: number; t: number } {
  const { pattern, text, pathname } = match;
  let next = p + 1;
  let matchSlash = !pathname;
  if (at(pattern, next) === STAR) {
    const second = next;
    while (at(pattern, ++next) === STAR);
    const leading = second - start < 2 || pattern[second - 2] === SLASH;
    const rest = at(pattern, next);
    const closes = rest === 0 || rest === SLASH || (rest === BACKSLASH && at(pattern, next + 1) === SLASH);
    // `**/` at a component start may match no directory at all.
    if (pathname && leading && closes && rest === SLASH && dowild(match, next + 1, t) === MATCH)
      return MATCH;
    matchSlash = !pathname || (leading && closes);
  }
  if (at(pattern, next) === 0) {
    // A final `**` matches everything; a final `*` only what has no more slashes.
    return !matchSlash && text.indexOf(SLASH, t) >= 0 ? ABORT_TO_STARSTAR : MATCH;
  }
  if (!matchSlash && pattern[next] === SLASH) {
    // One `*` then a slash matches the rest of this directory name.
    const slash = text.indexOf(SLASH, t);
    return slash < 0 ? ABORT_ALL : { p: next, t: slash };
  }
  return starRest(match, next, t, matchSlash);
}

/** Try the rest of the pattern at each text position the star may stop at. */
function starRest(match: Match, p: number, from: number, matchSlash: boolean) {
  const { pattern, text } = match;
  for (let t = from; at(text, t) !== 0; t++) {
    const literal = at(pattern, p);
    // A literal after the star must start the rest, so skip to its next occurrence.
    if (!isGlobSpecial(literal)) t = seek(text, t, literal, matchSlash);
    if (at(text, t) !== literal && !isGlobSpecial(literal))
      return matchSlash ? ABORT_ALL : ABORT_TO_STARSTAR;
    const result = dowild(match, p, t);
    if (result !== NO_MATCH && (!matchSlash || result !== ABORT_TO_STARSTAR)) return result;
    if (result === NO_MATCH && !matchSlash && text[t] === SLASH) return ABORT_TO_STARSTAR;
  }
  return ABORT_ALL;
}

/** The first position from `t` holding `byte`, stopping at a slash unless one may be crossed. */
function seek(text: Uint8Array, from: number, byte: number, matchSlash: boolean) {
  let t = from;
  while (at(text, t) !== 0 && (matchSlash || text[t] !== SLASH) && text[t] !== byte) t++;
  return t;
}

/** Git's GIT_GLOB_SPECIAL: `*`, `?`, `[` and `\`. */
function isGlobSpecial(byte: number) {
  return byte === STAR || byte === QUESTION || byte === OPEN || byte === BACKSLASH;
}

/**
 * A bracket at `start` against `byte`: the index of its closing `]` when it matches, else
 * NO_MATCH or ABORT_ALL. A reversed range adds no matches, and its first endpoint still matches
 * as a literal, as in native `dowild`: `[z-a]` matches `z` and not `a`.
 */
function bracket(
  pattern: Uint8Array,
  start: number,
  byte: number,
  pathname: boolean,
): { end: number } | { result: number } {
  let p = start + 1;
  let character = at(pattern, p);
  if (character === CARET) character = BANG;
  const negated = character === BANG;
  if (negated) character = at(pattern, ++p);
  let previous = 0;
  let matched = false;
  do {
    const step = bracketItem(pattern, p, byte, previous);
    if (step === undefined) return { result: ABORT_ALL };
    matched ||= step.matched;
    previous = step.previous;
    p = step.p + 1;
    character = at(pattern, p);
  } while (character !== CLOSE);
  if (matched === negated || (pathname && byte === SLASH)) return { result: NO_MATCH };
  return { end: p };
}

interface BracketStep {
  readonly matched: boolean;
  /** The byte a following `-` starts a range from, or 0 after a range or class. */
  readonly previous: number;
  /** The last pattern byte this item used. */
  readonly p: number;
}

function bracketItem(pattern: Uint8Array, p: number, byte: number, previous: number): BracketStep | undefined {
  const character = at(pattern, p);
  if (!character) return undefined;
  if (character === BACKSLASH) {
    const escaped = at(pattern, p + 1);
    return escaped ? { matched: byte === escaped, previous: escaped, p: p + 1 } : undefined;
  }
  const following = at(pattern, p + 1);
  if (character === DASH && previous && following && following !== CLOSE) {
    const escaped = following === BACKSLASH;
    const last = escaped ? at(pattern, p + 2) : following;
    if (!last) return undefined;
    return { matched: byte <= last && byte >= previous, previous: 0, p: escaped ? p + 2 : p + 1 };
  }
  if (character === OPEN && following === COLON) return namedClass(pattern, p, byte);
  return { matched: byte === character, previous: character, p };
}

/** `[:name:]`, or a literal `[` when no `:]` closes it. */
function namedClass(pattern: Uint8Array, p: number, byte: number): BracketStep | undefined {
  const start = p + 2;
  let end = start;
  while (at(pattern, end) && pattern[end] !== CLOSE) end++;
  if (!at(pattern, end)) return undefined;
  if (end - start - 1 < 0 || pattern[end - 1] !== COLON)
    return { matched: byte === OPEN, previous: OPEN, p };
  const name = String.fromCharCode(...pattern.subarray(start, end - 1));
  // A Map, so a name such as `toString` finds nothing through Object.prototype.
  const test = CLASSES.get(name);
  return test ? { matched: test(byte), previous: 0, p: end } : undefined;
}

const isUpper = (byte: number) => byte >= 0x41 && byte <= 0x5a;
const isLower = (byte: number) => byte >= 0x61 && byte <= 0x7a;
const isDigit = (byte: number) => byte >= 0x30 && byte <= 0x39;
const isAlpha = (byte: number) => isUpper(byte) || isLower(byte);
const isPunct = (byte: number) => byte > 0x20 && byte < 0x7f && !isAlpha(byte) && !isDigit(byte);

const CLASSES = new Map<string, (byte: number) => boolean>([
  ["alnum", (byte) => isAlpha(byte) || isDigit(byte)],
  ["alpha", isAlpha],
  ["blank", (byte) => byte === 0x20 || byte === 0x09],
  ["cntrl", (byte) => byte < 0x20 || byte === 0x7f],
  ["digit", isDigit],
  ["graph", (byte) => byte > 0x20 && byte < 0x7f],
  ["lower", isLower],
  ["print", (byte) => byte >= 0x20 && byte <= 0x7e],
  ["punct", isPunct],
  // Git's isspace has no vertical tab or form feed.
  ["space", (byte) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d],
  ["upper", isUpper],
  ["xdigit", (byte) => isDigit(byte) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66)],
]);
