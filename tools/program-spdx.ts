import assert from "node:assert/strict";

export type LicensePolicy = "permissive" | "copyleft-opt-in";
export type LicenseCategory = "permissive" | "copyleft";

const PERMISSIVE_ORDER = [
  "MIT",
  "X11-distribute-modifications-variant",
  // Published coreutils receipts label ncurses MIT-open-group; their verification still needs it.
  "MIT-open-group",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Unlicense",
  "CC0-1.0",
  "MIT-0",
  "0BSD",
  "Zlib",
  "BSL-1.0",
  "Unicode-3.0",
  "ICU",
  "PSF-2.0",
  "LicenseRef-Lucent-One-True-Awk",
] as const;

const COPYLEFT_ORDER = [
  "MPL-2.0",
  "LGPL-2.1-or-later",
  "LGPL-2.1-only",
  "LGPL-3.0-or-later",
  "LGPL-3.0-only",
  "GPL-2.0-or-later",
  "GPL-2.0-only",
  "GPL-3.0-or-later",
  "GPL-3.0-only",
] as const;

export const PERMISSIVE_SPDX_ALLOWLIST: ReadonlySet<string> = new Set(PERMISSIVE_ORDER);
export const COPYLEFT_SPDX_ALLOWLIST: ReadonlySet<string> = new Set(COPYLEFT_ORDER);

const permissiveRank = new Map<string, number>(PERMISSIVE_ORDER.map((id, index) => [id, index]));
const copyleftRank = new Map<string, number>(COPYLEFT_ORDER.map((id, index) => [id, index]));

const UPSTREAM_LICENSE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["Lucent Technologies permissive license", "LicenseRef-Lucent-One-True-Awk"],
  ["MIT License", "MIT"],
]);

export type SpdxNode =
  | { readonly kind: "leaf"; readonly id: string }
  | { readonly kind: "and"; readonly left: SpdxNode; readonly right: SpdxNode }
  | { readonly kind: "or"; readonly left: SpdxNode; readonly right: SpdxNode };

export interface SpdxEvaluation {
  readonly declared: string;
  readonly normalized: string;
  readonly selectedBranches: string[];
  readonly effectiveSpdx: string;
  readonly category: LicenseCategory;
}

type Token =
  | { readonly kind: "lparen" }
  | { readonly kind: "rparen" }
  | { readonly kind: "and" }
  | { readonly kind: "or" }
  | { readonly kind: "with" }
  | { readonly kind: "id"; readonly value: string };

const idChar = /^[A-Za-z0-9.+_-]$/;

function readIdentifier(
  input: string,
  start: number,
): { readonly value: string; readonly next: number } {
  let end = start;
  while (end < input.length && idChar.test(input[end] ?? "")) end++;
  const value = input.slice(start, end);
  assert.ok(value.length > 0, `Invalid SPDX token at offset ${start} in "${input}"`);
  return { value, next: end };
}

function classifyIdentifier(value: string): Token {
  if (value === "AND") return { kind: "and" };
  if (value === "OR") return { kind: "or" };
  if (value === "WITH") return { kind: "with" };
  return { kind: "id", value };
}

function tokenizeSpdx(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const ch = input[index] ?? "";
    if (/\s/.test(ch)) {
      index++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      index++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      index++;
      continue;
    }
    if (ch === "/") {
      // Legacy Cargo SPDX separator (e.g. "MIT/Apache-2.0") is equivalent to OR.
      tokens.push({ kind: "or" });
      index++;
      continue;
    }
    const { value, next } = readIdentifier(input, index);
    tokens.push(classifyIdentifier(value));
    index = next;
  }
  return tokens;
}

class SpdxParser {
  private index = 0;
  private readonly tokens: readonly Token[];
  private readonly raw: string;

  constructor(tokens: readonly Token[], raw: string) {
    this.tokens = tokens;
    this.raw = raw;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private consume(): Token {
    const token = this.tokens[this.index++];
    assert.ok(token, `Unexpected end of SPDX expression: "${this.raw}"`);
    return token;
  }

  parse(): SpdxNode {
    assert.ok(this.tokens.length > 0, `Empty SPDX expression: "${this.raw}"`);
    const node = this.parseOr();
    assert.equal(
      this.index,
      this.tokens.length,
      `Unexpected trailing token in SPDX expression: "${this.raw}"`,
    );
    return node;
  }

  private parseOr(): SpdxNode {
    let left = this.parseAnd();
    while (this.peek()?.kind === "or") {
      this.consume();
      const right = this.parseAnd();
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(): SpdxNode {
    let left = this.parsePrimary();
    while (this.peek()?.kind === "and") {
      this.consume();
      const right = this.parsePrimary();
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parsePrimary(): SpdxNode {
    const token = this.consume();
    if (token.kind === "lparen") {
      const inner = this.parseOr();
      const closing = this.consume();
      assert.equal(
        closing.kind,
        "rparen",
        `Unclosed parenthesis in SPDX expression: "${this.raw}"`,
      );
      return inner;
    }
    assert.equal(token.kind, "id", `Expected SPDX license identifier in "${this.raw}"`);
    if (this.peek()?.kind !== "with") return { kind: "leaf", id: token.value };
    this.consume();
    const exception = this.consume();
    assert.equal(exception.kind, "id", `Expected SPDX exception after WITH in "${this.raw}"`);
    return { kind: "leaf", id: `${token.value} WITH ${exception.value}` };
  }
}

export function parseSpdxExpression(expression: string): SpdxNode {
  const trimmed = expression.trim();
  assert.ok(trimmed.length > 0, "SPDX expression must be non-empty");
  return new SpdxParser(tokenizeSpdx(trimmed), trimmed).parse();
}

export function formatSpdxNode(node: SpdxNode): string {
  if (node.kind === "leaf") return node.id;
  if (node.kind === "and") {
    const left =
      node.left.kind === "or" ? `(${formatSpdxNode(node.left)})` : formatSpdxNode(node.left);
    const right =
      node.right.kind === "or" ? `(${formatSpdxNode(node.right)})` : formatSpdxNode(node.right);
    return `${left} AND ${right}`;
  }
  return `${formatSpdxNode(node.left)} OR ${formatSpdxNode(node.right)}`;
}

export function normalizeUpstreamLicenseLabel(label: string): string {
  const trimmed = label.trim();
  return UPSTREAM_LICENSE_ALIASES.get(trimmed) ?? trimmed;
}

export function combineEffectiveSpdx(branches: readonly string[]): string {
  const unique = Array.from(new Set(branches)).sort();
  assert.ok(unique.length > 0, "SPDX closure has no selected license branches");
  return unique.join(" AND ");
}

interface BranchChoice {
  readonly branches: string[];
  readonly category: LicenseCategory;
  readonly rank: number;
}

function chooseLeaf(
  id: string,
  policy: LicensePolicy,
  rejected: Set<string>,
): BranchChoice | undefined {
  const permissive = permissiveRank.get(id);
  if (permissive !== undefined) {
    return { branches: [id], category: "permissive", rank: permissive };
  }
  const copyleft = copyleftRank.get(id);
  if (copyleft !== undefined && policy === "copyleft-opt-in") {
    return { branches: [id], category: "copyleft", rank: copyleft };
  }
  rejected.add(id);
  return undefined;
}

function isBetterChoice(candidate: BranchChoice, incumbent: BranchChoice): boolean {
  if (candidate.category !== incumbent.category) return candidate.category === "permissive";
  if (candidate.branches.length !== incumbent.branches.length) {
    return candidate.branches.length < incumbent.branches.length;
  }
  if (candidate.rank !== incumbent.rank) return candidate.rank < incumbent.rank;
  return candidate.branches.join(" AND ") < incumbent.branches.join(" AND ");
}

function evaluateNode(
  node: SpdxNode,
  policy: LicensePolicy,
  rejected: Set<string>,
): BranchChoice | undefined {
  if (node.kind === "leaf") return chooseLeaf(node.id, policy, rejected);
  if (node.kind === "or") {
    const left = evaluateNode(node.left, policy, rejected);
    const right = evaluateNode(node.right, policy, rejected);
    if (!left) return right;
    if (!right) return left;
    return isBetterChoice(left, right) ? left : right;
  }
  const left = evaluateNode(node.left, policy, rejected);
  const right = evaluateNode(node.right, policy, rejected);
  if (!left || !right) return undefined;
  const branches = Array.from(new Set(left.branches.concat(right.branches))).sort();
  const category: LicenseCategory =
    left.category === "copyleft" || right.category === "copyleft" ? "copyleft" : "permissive";
  return { branches, category, rank: Math.max(left.rank, right.rank) };
}

export function evaluateSpdxExpression(
  expression: string,
  policy: LicensePolicy,
  context = "SPDX expression",
): SpdxEvaluation {
  const ast = parseSpdxExpression(expression);
  const rejected = new Set<string>();
  const choice = evaluateNode(ast, policy, rejected);
  if (!choice) {
    const denied = Array.from(rejected).sort().join(", ");
    throw new Error(
      `${context}: no permitted SPDX branch for "${expression.trim()}" under policy "${policy}" (disallowed: ${denied || "unknown"})`,
    );
  }
  return {
    declared: expression.trim(),
    normalized: formatSpdxNode(ast),
    selectedBranches: choice.branches,
    effectiveSpdx: combineEffectiveSpdx(choice.branches),
    category: choice.category,
  };
}

/** Licences the FSF lists as incompatible with GPL-2.0-only in one combined work. */
const GPL2_ONLY_INCOMPATIBLE: ReadonlySet<string> = new Set([
  "Apache-2.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
]);

/** Refuse a closure that combines GPL-2.0-only with a licence it cannot be combined with. */
export function assertGpl2OnlyCompatible(
  components: readonly { readonly name: string; readonly selectedBranches: readonly string[] }[],
  context: string,
): void {
  if (!components.some((component) => component.selectedBranches.includes("GPL-2.0-only"))) return;
  const conflicts = components.flatMap((component) =>
    component.selectedBranches
      .filter((branch) => GPL2_ONLY_INCOMPATIBLE.has(branch))
      .map((branch) => `${component.name} (${branch})`),
  );
  if (conflicts.length === 0) return;
  throw new Error(`${context}: GPL-2.0-only cannot be combined with ${conflicts.join(", ")}`);
}

export function assertCategoryPermitted(
  category: LicenseCategory,
  policy: LicensePolicy,
  context: string,
): void {
  if (category === "copyleft" && policy !== "copyleft-opt-in") {
    throw new Error(`${context}: copyleft license requires explicit opt-in`);
  }
}
