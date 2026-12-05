import { defineConfig, type OxlintOverride } from "oxlint";
import { retiredImportOverrides } from "./tooling/owners/imports.ts";

// Quality tooling keeps the default depth and a lower complexity, with no explicit `any`.
const toolingOverride: OxlintOverride = {
  files: ["tooling/quality*.ts"],
  rules: {
    "max-depth": ["error", 3],
    complexity: ["error", 15],
    "typescript/no-explicit-any": "error",
  },
};

export default defineConfig({
  plugins: ["typescript", "unicorn", "oxc", "import"],
  categories: {
    correctness: "error",
  },
  rules: {
    "no-unused-vars": [
      "error",
      {
        args: "all",
        argsIgnorePattern: "^_",
        caughtErrors: "all",
        caughtErrorsIgnorePattern: "^_",
      },
    ],
    eqeqeq: ["error", "always"],
    "no-var": "error",
    "prefer-const": "error",
    "no-duplicate-imports": "error",
    "import/no-cycle": "error",
    complexity: [
      "error",
      {
        max: 30,
        variant: "modified",
      },
    ],
    "max-nested-callbacks": ["error", 3],
    "max-depth": ["error", 3],
    "no-restricted-globals": [
      "error",
      {
        name: "name",
        message: "Use an explicit local name, not the browser worker/window global.",
      },
    ],
    "no-nested-ternary": "error",
    "no-else-return": "error",
  },
  ignorePatterns: ["**/dist/**", "**/.astro/**", "**/.wrangler/**"],
  overrides: [toolingOverride].concat(retiredImportOverrides()),
});
