// The TypeScript interrupt rewriter as an oracle for the Rust port's differential test
// (`crates/wafflify/tests/interrupt_differential.rs`). It reads requests from stdin and answers
// each on stdout, in order, until stdin closes.
//
// A request is a little-endian u32 length and a JSON header, then a u32 length and a module.
// The header is either rewrite options (`profile`, `interval`, `policy`) or `{ "facts": true }`,
// whose module is empty. An answer is a status byte, a u32 length and a payload: the rewritten
// module, the error message, or the rewriter's revision, interval and `runtime_proc` signature
// table as JSON.
import { RUNTIME_PROC_SIGNATURES } from "../../core/preview1-abi.ts";
import {
  INTERRUPT_INTERVAL,
  INTERRUPT_REWRITER_REVISION,
} from "../../interrupt/rewriter-internal.ts";
import { rewriteInterrupts, type InterruptRewriteOptions } from "../../interrupt/rewriter.ts";

const Status = Object.freeze({ Rewritten: 0, Refused: 1, Facts: 2 } as const);
const LENGTH_BYTES = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Header extends InterruptRewriteOptions {
  readonly facts?: boolean;
}

class Input {
  private buffered = new Uint8Array(0);
  private readonly reader = Bun.stdin.stream().getReader();

  /** The next `length` bytes, or undefined when stdin closes first. */
  async take(length: number): Promise<Uint8Array | undefined> {
    while (this.buffered.length < length) {
      const { value, done } = await this.reader.read();
      if (done) return undefined;
      const joined = new Uint8Array(this.buffered.length + value.length);
      joined.set(this.buffered);
      joined.set(value, this.buffered.length);
      this.buffered = joined;
    }
    const taken = this.buffered.slice(0, length);
    this.buffered = this.buffered.subarray(length);
    return taken;
  }

  async frame(): Promise<Uint8Array | undefined> {
    const length = await this.take(LENGTH_BYTES);
    if (!length) return undefined;
    return this.take(new DataView(length.buffer).getUint32(0, true));
  }
}

function answer(status: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + LENGTH_BYTES + payload.length);
  out[0] = status;
  new DataView(out.buffer).setUint32(1, payload.length, true);
  out.set(payload, 1 + LENGTH_BYTES);
  return out;
}

function facts(): Uint8Array {
  const signatures = Array.from(RUNTIME_PROC_SIGNATURES, ([name, signature]) => ({
    name,
    params: signature.params,
    results: signature.results,
  }));
  return encoder.encode(
    JSON.stringify({
      revision: INTERRUPT_REWRITER_REVISION,
      interval: INTERRUPT_INTERVAL,
      signatures,
    }),
  );
}

function rewrite(header: Header, module: Uint8Array): Uint8Array {
  try {
    return answer(Status.Rewritten, rewriteInterrupts(module, header));
  } catch (error) {
    if (!(error instanceof WebAssembly.CompileError)) throw error;
    return answer(Status.Refused, encoder.encode(error.message));
  }
}

const input = new Input();
const output = Bun.stdout.writer();
for (;;) {
  const header = await input.frame();
  const module = await input.frame();
  if (!header || !module) break;
  const options = JSON.parse(decoder.decode(header)) as Header;
  output.write(options.facts ? answer(Status.Facts, facts()) : rewrite(options, module));
  await output.flush();
}
