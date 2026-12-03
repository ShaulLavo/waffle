// Row IDs declared by the row files, read from source so the meta checks need not run any row.
// A templated ID such as `g3.token-${label}` matches any concrete ID with that shape.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const conformance = new URL("..", import.meta.url).pathname;
const ROW = /\brow\(\s*[`"]([^`"]+)[`"]/g;

function rowFiles(): string[] {
  return ["rows", "browser", "lab"].flatMap((directory) => {
    let names: string[] = [];
    try {
      names = readdirSync(join(conformance, directory));
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => join(conformance, directory, name));
  });
}

function pattern(id: string): RegExp {
  const parts = id.split(/\$\{[^}]+\}/).map((part) => part.replace(/[.*+?^()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join("[a-z0-9][a-z0-9.-]*")}$`);
}

/** Every declared row ID (templated ones as patterns). */
export function declaredRows(): RegExp[] {
  return rowFiles().flatMap((file) =>
    Array.from(readFileSync(file, "utf8").matchAll(ROW), (match) => pattern(match[1]!)),
  );
}

export function rowExists(rows: readonly RegExp[], id: string): boolean {
  return rows.some((row) => row.test(id));
}
