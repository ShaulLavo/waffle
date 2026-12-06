import { describe, expect, test } from "bun:test";
import {
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  normalizeUpstreamLicenseLabel,
  parseSpdxExpression,
} from "./program-spdx.ts";

describe("SPDX expression parser and branch selector", () => {
  test("selects permissive branch from dual permissive/copyleft expressions", () => {
    const dual = evaluateSpdxExpression("Apache-2.0 OR GPL-2.0-only", "permissive");
    expect(dual).toEqual({
      declared: "Apache-2.0 OR GPL-2.0-only",
      normalized: "Apache-2.0 OR GPL-2.0-only",
      selectedBranches: ["Apache-2.0"],
      effectiveSpdx: "Apache-2.0",
      category: "permissive",
    });

    const evenWhenOptedIn = evaluateSpdxExpression("GPL-3.0-or-later OR MIT", "copyleft-opt-in");
    expect(evenWhenOptedIn.selectedBranches).toEqual(["MIT"]);
    expect(evenWhenOptedIn.category).toBe("permissive");
  });

  test("handles Cargo legacy slash syntax, WITH exceptions, and parenthesized AND/OR", () => {
    expect(evaluateSpdxExpression("MIT/Apache-2.0", "permissive")).toMatchObject({
      normalized: "MIT OR Apache-2.0",
      selectedBranches: ["MIT"],
      effectiveSpdx: "MIT",
      category: "permissive",
    });

    expect(
      evaluateSpdxExpression("(MIT OR Apache-2.0) AND Unicode-3.0", "permissive"),
    ).toMatchObject({
      selectedBranches: ["MIT", "Unicode-3.0"],
      effectiveSpdx: "MIT AND Unicode-3.0",
      category: "permissive",
    });

    expect(
      evaluateSpdxExpression("Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT", "permissive"),
    ).toMatchObject({
      selectedBranches: ["MIT"],
      effectiveSpdx: "MIT",
      category: "permissive",
    });

    expect(evaluateSpdxExpression("Apache-2.0 WITH LLVM-exception", "permissive")).toMatchObject({
      selectedBranches: ["Apache-2.0 WITH LLVM-exception"],
      effectiveSpdx: "Apache-2.0 WITH LLVM-exception",
      category: "permissive",
    });
  });

  test("rejects copyleft under strict permissive policy and admits only with opt-in", () => {
    expect(() => evaluateSpdxExpression("GPL-3.0-or-later", "permissive", "diffutils")).toThrow(
      /diffutils: no permitted SPDX branch.*permissive.*GPL-3\.0-or-later/,
    );
    expect(() => evaluateSpdxExpression("MIT AND GPL-3.0-or-later", "permissive", "mixed")).toThrow(
      /no permitted SPDX branch/,
    );
    expect(() => evaluateSpdxExpression("MPL-2.0", "permissive")).toThrow(
      /no permitted SPDX branch/,
    );

    const optedIn = evaluateSpdxExpression("MIT AND GPL-3.0-or-later", "copyleft-opt-in");
    expect(optedIn.selectedBranches).toEqual(["GPL-3.0-or-later", "MIT"]);
    expect(optedIn.effectiveSpdx).toBe("GPL-3.0-or-later AND MIT");
    expect(optedIn.category).toBe("copyleft");
  });

  test("rejects unknown, proprietary, and malformed SPDX expressions", () => {
    for (const invalid of [
      "",
      "   ",
      "MIT OR",
      "(MIT",
      "MIT Apache-2.0",
      "Apache-2.0 WITH",
      "Proprietary-1.0",
      "WTFPL",
      "AGPL-3.0-only",
    ]) {
      expect(() => evaluateSpdxExpression(invalid, "copyleft-opt-in")).toThrow();
    }
    expect(() => parseSpdxExpression("MIT )")).toThrow();
  });

  test("normalizes known upstream license labels and combines effective SPDX canonically", () => {
    expect(normalizeUpstreamLicenseLabel("Lucent Technologies permissive license")).toBe(
      "LicenseRef-Lucent-One-True-Awk",
    );
    expect(combineEffectiveSpdx(["Unicode-3.0", "MIT", "MIT", "BSD-2-Clause"])).toBe(
      "BSD-2-Clause AND MIT AND Unicode-3.0",
    );
  });

  test("permits ICU in strict permissive policy for jq decNumber", () => {
    const evaluated = evaluateSpdxExpression(
      "MIT AND ICU AND BSD-3-Clause AND BSD-2-Clause",
      "permissive",
      "@waffle-os/jq",
    );
    expect(evaluated.selectedBranches).toEqual(["BSD-2-Clause", "BSD-3-Clause", "ICU", "MIT"]);
    expect(evaluated.effectiveSpdx).toBe("BSD-2-Clause AND BSD-3-Clause AND ICU AND MIT");
    expect(evaluated.category).toBe("permissive");
  });

  test("permits ncurses under its SPDX id and under the id published coreutils receipts record", () => {
    for (const id of ["X11-distribute-modifications-variant", "MIT-open-group"]) {
      const evaluated = evaluateSpdxExpression(`MIT AND ${id}`, "permissive", "@waffle-os/coreutils");
      expect(evaluated.selectedBranches).toEqual(["MIT", id].sort());
      expect(evaluated.category).toBe("permissive");
    }
  });
});
