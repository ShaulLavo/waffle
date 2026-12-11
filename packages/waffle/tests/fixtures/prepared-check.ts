// Loads a module `wafflify process --receipt` prepared, through the runtime's prepared path, for
// the CLI's test (`crates/wafflify-cli/tests/prepared.rs`). Arguments: the prepared module, its
// receipt, and the source's function imports and definition names as a sidecar would give them
// (`{ "importedFunctions": n, "names": [...] }`). Prints the runtime's constants and, for each
// output function index, the name the receipt's function map gives it.
import { readFileSync } from "node:fs";
import { InterruptProfile } from "../../core/interrupt-profile.ts";
import {
  admittedModuleDiagnostics,
  compileInterruptibleOwned,
} from "../../interrupt/loader-internal.ts";
import {
  FORK_ABI_EXPORT,
  FORK_PROFILE,
  parsePreparedReceipt,
  WAFFLIFY_REVISION,
} from "../../interrupt/prepared.ts";
import { bindSymbolSidecar } from "../../interrupt/symbols.ts";
import { inspectThreadSource } from "../../memory/declarations.ts";

const [modulePath, receiptPath, namesPath] = process.argv.slice(2);
if (!modulePath || !receiptPath || !namesPath)
  throw new Error("usage: prepared-check.ts <module.wasm> <receipt.json> <source-names.json>");

const bytes = new Uint8Array(readFileSync(modulePath));
const receipt = parsePreparedReceipt(JSON.parse(readFileSync(receiptPath, "utf8")));
const source: { importedFunctions: number; names: (string | null)[] } = JSON.parse(
  readFileSync(namesPath, "utf8"),
);
const module = await compileInterruptibleOwned(
  bytes,
  (snapshot) =>
    inspectThreadSource(snapshot, { prepared: true })
      ? InterruptProfile.Supervised
      : InterruptProfile.Ordinary,
  { prepared: receipt, symbolDiagnostics: true },
);
const facts = admittedModuleDiagnostics(module);
if (!facts) throw new Error("the prepared module recorded no diagnostics");
const table = bindSymbolSidecar(facts, {
  version: 1,
  source: receipt.source,
  named: receipt.source,
  importedFunctions: source.importedFunctions,
  names: source.names,
});
if (!table) throw new Error("the symbol sidecar did not bind to the prepared module");
const end = receipt.functions.reduce(
  (high, [output, , count]) => Math.max(high, output + count),
  0,
);
const lookups = Array.from({ length: end + 2 }, (_, index) => table.lookup(index) ?? null);
console.log(
  JSON.stringify({
    revision: WAFFLIFY_REVISION,
    forkProfile: FORK_PROFILE,
    forkAbiExport: FORK_ABI_EXPORT,
    lookups,
  }),
);
