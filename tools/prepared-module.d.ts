// The type of every generated `#prepared/<program>` module, for the early programs typecheck only.
// At runtime the specifier resolves through each family's package.json `imports` to the
// `-prepared.ts` module its build generated; tools/tsconfig.prepared.json checks those modules.
import type { PreparedReceipt } from "@waffle-os/runtime/programs";

export declare const prepared: PreparedReceipt;
