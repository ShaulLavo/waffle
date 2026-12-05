// Turns the "Retired imports" table of docs/architecture/owners.md into oxlint
// `no-restricted-imports` overrides. Every production directory bans the retired entries under the
// specifiers that resolve to them from there; each allowed importer gets its own override without
// the rows that list it, so an exemption covers one edge.
import { dirname, posix } from "node:path";
import type { OxlintOverride } from "oxlint";
import { productionFiles, readOwners, type RetiredImport } from "./map.ts";

interface RestrictedPath {
  name: string;
  importNames?: string[];
  message: string;
}

/** Every specifier that resolves to `entry` from a file in `directory`. */
function specifiers(directory: string, entry: string): string[] {
  const path = posix.relative(directory, entry);
  const relative = path.startsWith(".") ? path : `./${path}`;
  const stem = relative.replace(/\.ts$/, "");
  const forms = [`${stem}.js`, `${stem}.ts`, stem];
  if (!entry.endsWith("/index.ts")) return forms;
  const folder = posix.dirname(stem);
  return forms.concat(folder, `${folder}/`);
}

function restrictions(directory: string, rows: readonly RetiredImport[]): RestrictedPath[] {
  return rows.flatMap((row) => {
    const what = row.names.length ? row.names.join(", ") : row.entry;
    const message = `${what} is retired by \`${row.change}\`; see docs/architecture/owners.md.`;
    return specifiers(directory, row.entry).map((name) =>
      row.names.length ? { name, importNames: Array.from(row.names), message } : { name, message },
    );
  });
}

function override(
  files: string[],
  directory: string,
  rows: readonly RetiredImport[],
): OxlintOverride {
  return {
    files,
    rules: { "no-restricted-imports": ["error", { paths: restrictions(directory, rows) }] },
  };
}

export function retiredImportOverrides(): OxlintOverride[] {
  const { retired } = readOwners();
  const byDirectory = new Map<string, string[]>();
  for (const file of productionFiles()) {
    const directory = dirname(file);
    byDirectory.set(directory, (byDirectory.get(directory) ?? []).concat(file));
  }
  // Exact file lists: oxlint matches a slash-free glob such as `*.ts` at every depth.
  const directories = Array.from(byDirectory, ([directory, files]) =>
    override(files, directory, retired),
  );
  const importers = Array.from(new Set(retired.flatMap((row) => row.importers)));
  const exempt = importers.map((importer) =>
    override(
      [importer],
      dirname(importer),
      retired.filter((row) => !row.importers.includes(importer)),
    ),
  );
  return directories.concat(exempt);
}
