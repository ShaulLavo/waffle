// A `wafflify-process` operation for hand-built derivation fixtures, whose synthetic modules are
// published as they are: the operation records bytes it left unchanged, which the derivation
// accepts, since it checks the chain and the receipt rather than the instrumentation. Family
// scripts run this under Node, so it reaches the runtime only through the step's lazy loader.
import { programBytesIdentity } from "./program-derivation.ts"
import {
  programProfile,
  wafflifyCacheIdentity,
  wafflifyProcessOperation,
  type WafflifyProcessOperation,
} from "./program-wafflify.ts"
import { programFunctionLayout } from "./program-symbols.ts"

export function unchangedProcessOperation(bytes: Uint8Array): WafflifyProcessOperation {
  const identity = programBytesIdentity(bytes)
  const { importedFunctions, definitions } = programFunctionLayout(bytes)
  const { revision, interruptRevision } = wafflifyCacheIdentity()
  return {
    operation: wafflifyProcessOperation,
    revision,
    interruptRevision,
    input: identity,
    output: identity,
    receipt: {
      revision,
      source: identity,
      output: identity,
      profile: programProfile(bytes, true),
      fork: null,
      functions: definitions ? [[importedFunctions, importedFunctions, definitions]] : [],
    },
  }
}
