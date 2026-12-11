// A `wafflify-process` operation for hand-built derivation fixtures, whose synthetic modules are
// published as they are: the operation records bytes it left unchanged, which the derivation
// accepts, since it checks the chain and the receipt rather than the instrumentation.
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts";
import { WAFFLIFY_REVISION } from "../packages/waffle/interrupt/prepared.ts";
import { INTERRUPT_REWRITER_REVISION } from "../packages/waffle/interrupt/rewriter-internal.ts";
import { inspectThreadSource } from "../packages/waffle/memory/declarations.ts";
import { programBytesIdentity } from "./program-derivation.ts";
import { wafflifyProcessOperation, type WafflifyProcessOperation } from "./program-wafflify.ts";
import { programFunctionLayout } from "./program-symbols.ts";

export function unchangedProcessOperation(bytes: Uint8Array): WafflifyProcessOperation {
  const identity = programBytesIdentity(bytes);
  const { importedFunctions, definitions } = programFunctionLayout(bytes);
  return {
    operation: wafflifyProcessOperation,
    revision: WAFFLIFY_REVISION,
    interruptRevision: INTERRUPT_REWRITER_REVISION,
    input: identity,
    output: identity,
    receipt: {
      revision: WAFFLIFY_REVISION,
      source: identity,
      output: identity,
      profile: inspectThreadSource(bytes, { prepared: true })
        ? InterruptProfile.Supervised
        : InterruptProfile.Ordinary,
      fork: null,
      functions: definitions ? [[importedFunctions, importedFunctions, definitions]] : [],
    },
  };
}
