/*
 * Adapted from Git v2.56.0 (a018953) xdiff, LibXDiff by Davide Libenzi.
 * Copyright (C) 2003 Davide Libenzi. TypeScript adaptation Copyright (C) 2026 Shaul Lavo.
 *
 * This file is free software; you can redistribute it and/or modify it under the terms of the
 * GNU Lesser General Public License as published by the Free Software Foundation; either
 * version 2.1 of the License, or (at your option) any later version. It is distributed in the
 * hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Lesser General Public
 * License, in third-party/git/LGPL-2.1.txt, for more details. Unlike the rest of this package,
 * which is MIT, this file is under the LGPL.
 */

/**
 * Git's default line diff, ported from xdiff (Git v2.56.0, a018953): `xprepare.c` classifies the
 * lines and sets aside those that cannot match, `xdiffi.c` runs Myers' divide and conquer with
 * xdiff's cost heuristics and then slides each change to where the indent heuristic places it,
 * and `xdl_build_script` lists the changes. Native's hunks, and so whether a patch applies over
 * repeated lines, follow from these exact choices; see docs/bun-patches.md.
 *
 * The recursion of `xdl_recs_cmp` is an explicit stack here, so no input size can exhaust the
 * call stack. Lines are compared by their exact text, as with no whitespace option.
 */

/** Old lines `[i1, i1 + chg1)` became new lines `[i2, i2 + chg2)`. */
export interface Change {
  readonly i1: number;
  readonly i2: number;
  readonly chg1: number;
  readonly chg2: number;
}

/** The changes from `old` to `next`, in order, as `xdl_diff` makes them with Git's default flags. */
export function diffLines(old: readonly string[], next: readonly string[]): Change[] {
  const classes = new Map<string, number>();
  const counts: [number, number][] = [];
  const one = prepare(old, classes, counts, 0);
  const two = prepare(next, classes, counts, 1);
  trimEnds(one, two);
  cleanupRecords(one, two, counts);
  compare(one, two);
  compact(one, two);
  compact(two, one);
  return buildScript(one, two);
}

interface Side {
  readonly lines: readonly string[];
  /** Each line's class: equal lines share one. */
  readonly records: Int32Array;
  /** `changed[i + 1]` for line `i`, with a false sentinel at both ends. */
  readonly changed: Uint8Array;
  /** The lines `xdl_split` compares, the others being settled already. */
  reference: Int32Array;
  nreff: number;
  dstart: number;
  dend: number;
}

function prepare(lines: readonly string[], classes: Map<string, number>, counts: [number, number][], side: 0 | 1): Side {
  const records = new Int32Array(lines.length);
  lines.forEach((line, index) => {
    let id = classes.get(line);
    if (id === undefined) {
      id = counts.length;
      classes.set(line, id);
      counts.push([0, 0]);
    }
    counts[id]![side]++;
    records[index] = id;
  });
  const changed = new Uint8Array(lines.length + 2);
  return { lines, records, changed, reference: new Int32Array(0), nreff: 0, dstart: 0, dend: lines.length - 1 };
}

const isChanged = (side: Side, line: number) => side.changed[line + 1] === 1;
const setChanged = (side: Side, line: number, value: boolean) => {
  side.changed[line + 1] = value ? 1 : 0;
};

/** `xdl_trim_ends`: the common first and last lines are not part of the problem. */
function trimEnds(one: Side, two: Side) {
  const limit = Math.min(one.records.length, two.records.length);
  let start = 0;
  while (start < limit && one.records[start] === two.records[start]) start++;
  let end = 0;
  const one1 = one.records.length - 1;
  const two1 = two.records.length - 1;
  while (end < limit - start && one.records[one1 - end] === two.records[two1 - end]) end++;
  one.dstart = two.dstart = start;
  one.dend = one1 - end;
  two.dend = two1 - end;
}

const KPDIS_RUN = 4;
const MAX_EQLIMIT = 1024;
const SIMSCAN_WINDOW = 100;
const DISCARD = 0;
const KEEP = 1;
const INVESTIGATE = 2;

function bogosqrt(n: number) {
  let root = 1;
  for (let rest = n; rest > 0; rest = Math.floor(rest / 4)) root *= 2;
  return root;
}

/**
 * `xdl_cleanup_records`: a line with no match on the other side is changed, and so is a line with
 * many matches inside a run of such lines. The rest go to `xdl_split`.
 */
function cleanupRecords(one: Side, two: Side, counts: readonly (readonly [number, number])[]) {
  const actions = (side: Side, other: 0 | 1) => {
    const limit = Math.min(bogosqrt(side.records.length), MAX_EQLIMIT);
    const length = side.dend - side.dstart + 1;
    const action = new Uint8Array(Math.max(length, 0));
    for (let index = 0; index < length; index++) {
      action[index] = actionOf(counts[side.records[index + side.dstart]!]![other], limit);
    }
    return action;
  };
  settle(one, actions(one, 1));
  settle(two, actions(two, 0));
}

function actionOf(matches: number, limit: number) {
  if (matches === 0) return DISCARD;
  return matches < limit ? KEEP : INVESTIGATE;
}

function settle(side: Side, action: Uint8Array) {
  side.reference = new Int32Array(action.length);
  side.nreff = 0;
  for (let index = 0; index < action.length; index++) {
    const keep = action[index] === KEEP || (action[index] === INVESTIGATE && !cleanMultimatch(action, index));
    if (keep) side.reference[side.nreff++] = index + side.dstart;
    else setChanged(side, index + side.dstart, true);
  }
}

/** `xdl_clean_mmatch`: whether the many-match line at `at` sits among enough unmatched lines. */
function cleanMultimatch(action: Uint8Array, at: number) {
  const start = Math.max(0, at - SIMSCAN_WINDOW);
  const end = Math.min(action.length - 1, at + SIMSCAN_WINDOW);
  const before = run(action, at, -1, at - start);
  if (before.discarded === 0) return false;
  const after = run(action, at, 1, end - at);
  if (after.discarded === 0) return false;
  const multiple = before.multiple + after.multiple;
  return multiple * KPDIS_RUN < multiple + before.discarded + after.discarded;
}

/** The unmatched and many-match lines next to `at`, up to the first line with few matches. */
function run(action: Uint8Array, at: number, step: 1 | -1, reach: number) {
  let discarded = 0;
  let multiple = 1;
  for (let distance = 1; distance <= reach; distance++) {
    const value = action[at + step * distance];
    if (value === KEEP) break;
    if (value === DISCARD) discarded++;
    else multiple++;
  }
  return { discarded, multiple };
}

const MAX_COST_MIN = 256;
const HEUR_MIN_COST = 256;
const LINE_MAX = 0x7fffffff;
const SNAKE_CNT = 20;
const K_HEUR = 4;

interface Split {
  i1: number;
  i2: number;
  minLow: boolean;
  minHigh: boolean;
}

/** The two sides' compared lines and the Myers state `xdl_do_diff` allocates once. */
class Boxes {
  readonly hash1: Int32Array;
  readonly hash2: Int32Array;
  readonly forward: Int32Array;
  readonly backward: Int32Array;
  /** Index of diagonal 0 in `forward` and `backward`. */
  readonly zero: number;
  readonly maxCost: number;

  constructor(one: Side, two: Side) {
    this.hash1 = Int32Array.from(one.reference.subarray(0, one.nreff), (line) => one.records[line]!);
    this.hash2 = Int32Array.from(two.reference.subarray(0, two.nreff), (line) => two.records[line]!);
    const diagonals = one.nreff + two.nreff + 3;
    this.forward = new Int32Array(diagonals);
    this.backward = new Int32Array(diagonals);
    this.zero = two.nreff + 1;
    this.maxCost = Math.max(bogosqrt(diagonals), MAX_COST_MIN);
  }

  /** `xdl_split`: where the middle snake of the box crosses, or a heuristic point past the cost limits. */
  split(off1: number, lim1: number, off2: number, lim2: number, needMin: boolean): Split {
    const { hash1, hash2, forward: kvdf, backward: kvdb, zero } = this;
    const dmin = off1 - lim2;
    const dmax = lim1 - off2;
    const fmid = off1 - off2;
    const bmid = lim1 - lim2;
    const odd = ((fmid - bmid) & 1) === 1;
    let fmin = fmid;
    let fmax = fmid;
    let bmin = bmid;
    let bmax = bmid;
    kvdf[fmid + zero] = off1;
    kvdb[bmid + zero] = lim1;
    for (let cost = 1; ; cost++) {
      let gotSnake = false;
      if (fmin > dmin) kvdf[--fmin - 1 + zero] = -1;
      else ++fmin;
      if (fmax < dmax) kvdf[++fmax + 1 + zero] = -1;
      else --fmax;
      for (let d = fmax; d >= fmin; d -= 2) {
        let i1 = kvdf[d - 1 + zero]! >= kvdf[d + 1 + zero]! ? kvdf[d - 1 + zero]! + 1 : kvdf[d + 1 + zero]!;
        const prev = i1;
        let i2 = i1 - d;
        while (i1 < lim1 && i2 < lim2 && hash1[i1] === hash2[i2]) {
          i1++;
          i2++;
        }
        if (i1 - prev > SNAKE_CNT) gotSnake = true;
        kvdf[d + zero] = i1;
        if (odd && bmin <= d && d <= bmax && kvdb[d + zero]! <= i1) return { i1, i2, minLow: true, minHigh: true };
      }
      if (bmin > dmin) kvdb[--bmin - 1 + zero] = LINE_MAX;
      else ++bmin;
      if (bmax < dmax) kvdb[++bmax + 1 + zero] = LINE_MAX;
      else --bmax;
      for (let d = bmax; d >= bmin; d -= 2) {
        let i1 = kvdb[d - 1 + zero]! < kvdb[d + 1 + zero]! ? kvdb[d - 1 + zero]! : kvdb[d + 1 + zero]! - 1;
        const prev = i1;
        let i2 = i1 - d;
        while (i1 > off1 && i2 > off2 && hash1[i1 - 1] === hash2[i2 - 1]) {
          i1--;
          i2--;
        }
        if (prev - i1 > SNAKE_CNT) gotSnake = true;
        kvdb[d + zero] = i1;
        if (!odd && fmin <= d && d <= fmax && i1 <= kvdf[d + zero]!) return { i1, i2, minLow: true, minHigh: true };
      }
      if (needMin) continue;
      if (gotSnake && cost > HEUR_MIN_COST) {
        const found =
          this.forwardSnake(off1, lim1, off2, lim2, fmin, fmax, fmid, cost) ??
          this.backwardSnake(off1, lim1, off2, lim2, bmin, bmax, bmid, cost);
        if (found) return found;
      }
      if (cost >= this.maxCost) return this.furthest(off1, lim1, off2, lim2, [fmin, fmax], [bmin, bmax]);
    }
  }

  /** A forward diagonal far along, close to the middle, and ending in a snake, if any. */
  private forwardSnake(off1: number, lim1: number, off2: number, lim2: number, fmin: number, fmax: number, fmid: number, cost: number) {
    const { hash1, hash2, forward: kvdf, zero } = this;
    let best = 0;
    let found: Split | undefined;
    for (let d = fmax; d >= fmin; d -= 2) {
      const i1 = kvdf[d + zero]!;
      const i2 = i1 - d;
      const value = i1 - off1 + (i2 - off2) - Math.abs(d - fmid);
      if (value <= K_HEUR * cost || value <= best) continue;
      if (off1 + SNAKE_CNT > i1 || i1 >= lim1 || off2 + SNAKE_CNT > i2 || i2 >= lim2) continue;
      let k = 1;
      while (k <= SNAKE_CNT && hash1[i1 - k] === hash2[i2 - k]) k++;
      if (k <= SNAKE_CNT) continue;
      best = value;
      found = { i1, i2, minLow: true, minHigh: false };
    }
    return found;
  }

  /** The backward counterpart of `forwardSnake`. */
  private backwardSnake(off1: number, lim1: number, off2: number, lim2: number, bmin: number, bmax: number, bmid: number, cost: number) {
    const { hash1, hash2, backward: kvdb, zero } = this;
    let best = 0;
    let found: Split | undefined;
    for (let d = bmax; d >= bmin; d -= 2) {
      const i1 = kvdb[d + zero]!;
      const i2 = i1 - d;
      const value = lim1 - i1 + (lim2 - i2) - Math.abs(d - bmid);
      if (value <= K_HEUR * cost || value <= best) continue;
      if (off1 >= i1 || i1 > lim1 - SNAKE_CNT || off2 >= i2 || i2 > lim2 - SNAKE_CNT) continue;
      let k = 0;
      while (k < SNAKE_CNT && hash1[i1 + k] === hash2[i2 + k]) k++;
      if (k < SNAKE_CNT) continue;
      best = value;
      found = { i1, i2, minLow: false, minHigh: true };
    }
    return found;
  }

  /** Past the cost limit: the furthest-reaching diagonal of either direction. */
  private furthest(off1: number, lim1: number, off2: number, lim2: number, [fmin, fmax]: [number, number], [bmin, bmax]: [number, number]): Split {
    const { forward: kvdf, backward: kvdb, zero } = this;
    let fbest = -1;
    let fbest1 = -1;
    for (let d = fmax; d >= fmin; d -= 2) {
      let i1 = Math.min(kvdf[d + zero]!, lim1);
      let i2 = i1 - d;
      if (lim2 < i2) {
        i1 = lim2 + d;
        i2 = lim2;
      }
      if (fbest < i1 + i2) {
        fbest = i1 + i2;
        fbest1 = i1;
      }
    }
    let bbest = LINE_MAX;
    let bbest1 = LINE_MAX;
    for (let d = bmax; d >= bmin; d -= 2) {
      let i1 = Math.max(off1, kvdb[d + zero]!);
      let i2 = i1 - d;
      if (i2 < off2) {
        i1 = off2 + d;
        i2 = off2;
      }
      if (i1 + i2 < bbest) {
        bbest = i1 + i2;
        bbest1 = i1;
      }
    }
    if (lim1 + lim2 - bbest < fbest - (off1 + off2)) return { i1: fbest1, i2: fbest - fbest1, minLow: true, minHigh: false };
    return { i1: bbest1, i2: bbest - bbest1, minLow: false, minHigh: true };
  }
}

/**
 * `xdl_recs_cmp`: shrink each box past its common ends, mark the rest of a box with one empty
 * side as changed, and split any other box in two. The boxes are independent, so a stack visits
 * them in place of upstream's recursion.
 */
function compare(one: Side, two: Side) {
  const boxes = new Boxes(one, two);
  const { hash1, hash2 } = boxes;
  const stack: [number, number, number, number, boolean][] = [[0, one.nreff, 0, two.nreff, false]];
  for (let box = stack.pop(); box; box = stack.pop()) {
    let [off1, lim1, off2, lim2] = box;
    while (off1 < lim1 && off2 < lim2 && hash1[off1] === hash2[off2]) {
      off1++;
      off2++;
    }
    while (off1 < lim1 && off2 < lim2 && hash1[lim1 - 1] === hash2[lim2 - 1]) {
      lim1--;
      lim2--;
    }
    if (off1 === lim1) {
      for (let line = off2; line < lim2; line++) setChanged(two, two.reference[line]!, true);
      continue;
    }
    if (off2 === lim2) {
      for (let line = off1; line < lim1; line++) setChanged(one, one.reference[line]!, true);
      continue;
    }
    const split = boxes.split(off1, lim1, off2, lim2, box[4]);
    stack.push([split.i1, lim1, split.i2, lim2, split.minHigh], [off1, split.i1, off2, split.i2, split.minLow]);
  }
}

/** A run of changed lines `[start, end)`, possibly empty. */
interface Group {
  start: number;
  end: number;
}

function groupInit(side: Side): Group {
  let end = 0;
  while (isChanged(side, end)) end++;
  return { start: 0, end };
}

function groupNext(side: Side, group: Group) {
  if (group.end === side.records.length) return false;
  group.start = group.end + 1;
  group.end = group.start;
  while (isChanged(side, group.end)) group.end++;
  return true;
}

function groupPrevious(side: Side, group: Group) {
  if (group.start === 0) return false;
  group.end = group.start - 1;
  group.start = group.end;
  while (isChanged(side, group.start - 1)) group.start--;
  return true;
}

function slideDown(side: Side, group: Group) {
  if (group.end >= side.records.length || side.records[group.start] !== side.records[group.end]) return false;
  setChanged(side, group.start++, false);
  setChanged(side, group.end++, true);
  while (isChanged(side, group.end)) group.end++;
  return true;
}

function slideUp(side: Side, group: Group) {
  if (group.start <= 0 || side.records[group.start - 1] !== side.records[group.end - 1]) return false;
  setChanged(side, --group.start, true);
  setChanged(side, --group.end, false);
  while (isChanged(side, group.start - 1)) group.start--;
  return true;
}

const INDENT_HEURISTIC_MAX_SLIDING = 100;

/**
 * `xdl_change_compact`: slide each group of changed lines as far up and down as equal lines allow,
 * merging groups it meets. A group that can line up with a change on the other side ends there;
 * otherwise the indent heuristic picks its place.
 */
function compact(side: Side, other: Side) {
  const group = groupInit(side);
  const opposite = groupInit(other);
  for (;;) {
    if (group.end !== group.start) placeGroup(side, other, group, opposite);
    if (!groupNext(side, group)) break;
    groupNext(other, opposite);
  }
}

function placeGroup(side: Side, other: Side, group: Group, opposite: Group) {
  let size: number;
  let earliestEnd: number;
  let endMatchingOther: number;
  do {
    size = group.end - group.start;
    endMatchingOther = -1;
    while (slideUp(side, group)) groupPrevious(other, opposite);
    earliestEnd = group.end;
    if (opposite.end > opposite.start) endMatchingOther = group.end;
    while (slideDown(side, group)) {
      groupNext(other, opposite);
      if (opposite.end > opposite.start) endMatchingOther = group.end;
    }
  } while (size !== group.end - group.start);
  if (group.end === earliestEnd) return;
  if (endMatchingOther !== -1) {
    while (opposite.end === opposite.start) {
      slideUp(side, group);
      groupPrevious(other, opposite);
    }
    return;
  }
  const best = bestShift(side, group, size, earliestEnd);
  while (group.end > best) {
    slideUp(side, group);
    groupPrevious(other, opposite);
  }
}

/** The group end, among the places it can slide to, that the indent heuristic scores best. */
function bestShift(side: Side, group: Group, size: number, earliestEnd: number) {
  let best = -1;
  let bestScore: Score = { indent: 0, penalty: 0 };
  const first = Math.max(earliestEnd, group.end - size - 1, group.end - INDENT_HEURISTIC_MAX_SLIDING);
  for (let shift = first; shift <= group.end; shift++) {
    const score: Score = { indent: 0, penalty: 0 };
    addSplit(measureSplit(side, shift), score);
    addSplit(measureSplit(side, shift - size), score);
    if (best !== -1 && compareScores(score, bestScore) > 0) continue;
    bestScore = score;
    best = shift;
  }
  return best;
}

const MAX_INDENT = 200;
const MAX_BLANKS = 20;

/** `get_indent`: a line's indent in columns, tabs to multiples of 8, or -1 for a blank line. */
function indentOf(line: string) {
  let indent = 0;
  for (let at = 0; at < line.length; at++) {
    const code = line.charCodeAt(at);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return indent;
    if (code === 0x20) indent += 1;
    else if (code === 0x09) indent += 8 - (indent % 8);
    if (indent >= MAX_INDENT) return MAX_INDENT;
  }
  return -1;
}

interface Measurement {
  endOfFile: boolean;
  indent: number;
  preBlank: number;
  preIndent: number;
  postBlank: number;
  postIndent: number;
}

/** `measure_split`: the lines around a split placed just before line `split`. */
function measureSplit(side: Side, split: number): Measurement {
  const { lines } = side;
  const endOfFile = split >= lines.length;
  const measured: Measurement = {
    endOfFile,
    indent: endOfFile ? -1 : indentOf(lines[split]!),
    preBlank: 0,
    preIndent: -1,
    postBlank: 0,
    postIndent: -1,
  };
  for (let line = split - 1; line >= 0; line--) {
    measured.preIndent = indentOf(lines[line]!);
    if (measured.preIndent !== -1) break;
    measured.preBlank++;
    if (measured.preBlank !== MAX_BLANKS) continue;
    measured.preIndent = 0;
    break;
  }
  for (let line = split + 1; line < lines.length; line++) {
    measured.postIndent = indentOf(lines[line]!);
    if (measured.postIndent !== -1) break;
    measured.postBlank++;
    if (measured.postBlank !== MAX_BLANKS) continue;
    measured.postIndent = 0;
    break;
  }
  return measured;
}

interface Score {
  indent: number;
  penalty: number;
}

const START_OF_FILE_PENALTY = 1;
const END_OF_FILE_PENALTY = 21;
const TOTAL_BLANK_WEIGHT = -30;
const POST_BLANK_WEIGHT = 6;
const RELATIVE_INDENT_PENALTY = -4;
const RELATIVE_INDENT_WITH_BLANK_PENALTY = 10;
const RELATIVE_OUTDENT_PENALTY = 24;
const RELATIVE_OUTDENT_WITH_BLANK_PENALTY = 17;
const RELATIVE_DEDENT_PENALTY = 23;
const RELATIVE_DEDENT_WITH_BLANK_PENALTY = 17;
const INDENT_WEIGHT = 60;

/** `score_add_split`. */
function addSplit(measured: Measurement, score: Score) {
  if (measured.preIndent === -1 && measured.preBlank === 0) score.penalty += START_OF_FILE_PENALTY;
  if (measured.endOfFile) score.penalty += END_OF_FILE_PENALTY;
  const postBlank = measured.indent === -1 ? 1 + measured.postBlank : 0;
  const totalBlank = measured.preBlank + postBlank;
  score.penalty += TOTAL_BLANK_WEIGHT * totalBlank + POST_BLANK_WEIGHT * postBlank;
  const indent = measured.indent === -1 ? measured.postIndent : measured.indent;
  score.indent += indent;
  if (indent === -1 || measured.preIndent === -1 || indent === measured.preIndent) return;
  score.penalty += relativePenalty(measured, indent, totalBlank !== 0);
}

function relativePenalty(measured: Measurement, indent: number, blanks: boolean) {
  if (indent > measured.preIndent) return blanks ? RELATIVE_INDENT_WITH_BLANK_PENALTY : RELATIVE_INDENT_PENALTY;
  if (measured.postIndent !== -1 && measured.postIndent > indent)
    return blanks ? RELATIVE_OUTDENT_WITH_BLANK_PENALTY : RELATIVE_OUTDENT_PENALTY;
  return blanks ? RELATIVE_DEDENT_WITH_BLANK_PENALTY : RELATIVE_DEDENT_PENALTY;
}

/** `score_cmp`: below zero when `one` is the better split. */
function compareScores(one: Score, two: Score) {
  return INDENT_WEIGHT * Math.sign(one.indent - two.indent) + (one.penalty - two.penalty);
}

/** `xdl_build_script`: each run of changed lines on either side, as one change. */
function buildScript(one: Side, two: Side) {
  const changes: Change[] = [];
  let i1 = one.records.length;
  let i2 = two.records.length;
  while (i1 >= 0 || i2 >= 0) {
    if (isChanged(one, i1 - 1) || isChanged(two, i2 - 1)) {
      const end1 = i1;
      const end2 = i2;
      while (isChanged(one, i1 - 1)) i1--;
      while (isChanged(two, i2 - 1)) i2--;
      changes.push({ i1, i2, chg1: end1 - i1, chg2: end2 - i2 });
    }
    i1--;
    i2--;
  }
  return changes.reverse();
}
