// A `wafflify-process` operation for hand-built derivation fixtures. Their synthetic modules are
// instrumented with the runtime's interrupt rewriter, whose output the CLI reproduces byte for
// byte, so the fixtures need no native build. Family scripts run this under Node, so it reaches
// the runtime only through the step's lazy loader.
import { programBytesIdentity } from "./program-derivation.ts"
import { wafflifyProcessOperation, type WafflifyProcessOperation } from "./program-preparation.ts"
import { preparingRuntime, programProfile } from "./program-wafflify.ts"
import { programFunctionLayout } from "./program-symbols.ts"

/** Prepare stripped fixture bytes: the instrumented bytes and the operation that records them. */
export function preparedFixture(stripped: Uint8Array): {
  readonly bytes: Uint8Array
  readonly operation: WafflifyProcessOperation
} {
  const { prepared, rewriter } = preparingRuntime()
  const profile = programProfile(stripped, false)
  const bytes = rewriter.rewriteInterruptsOwned(new Uint8Array(stripped), { profile })
  const source = programFunctionLayout(stripped)
  const output = programFunctionLayout(bytes)
  const input = programBytesIdentity(stripped)
  const identity = programBytesIdentity(bytes)
  return {
    bytes,
    operation: {
      operation: wafflifyProcessOperation,
      revision: prepared.WAFFLIFY_REVISION,
      interruptRevision: rewriter.INTERRUPT_REWRITER_REVISION,
      input,
      output: identity,
      receipt: {
        revision: prepared.WAFFLIFY_REVISION,
        source: input,
        output: identity,
        profile,
        fork: null,
        functions: source.definitions
          ? [[output.importedFunctions, source.importedFunctions, source.definitions]]
          : [],
      },
    },
  }
}
