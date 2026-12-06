# Maintainable code

Use these examples when changing Waffle, together with the [quality gates and
scorecard](quality.md). They illustrate design choices, not replacements for the
runtime's existing public types or lifecycle rules.

## Use a closed type for a fixed domain

Bad: a spelling error becomes another accepted state, and the fallback hides it.

```ts
function stateLabel(state: string): string {
  if (state === "running") return "Running";
  return "Stopped";
}
```

Good: the type names the complete domain, and the mapping must cover every state.

```ts
type State = "running" | "stopped";

const stateLabels: Record<State, string> = {
  running: "Running",
  stopped: "Stopped",
};

function stateLabel(state: State): string {
  return stateLabels[state];
}
```

Validate untrusted strings at the boundary before treating them as a `State`;
a type assertion is not validation. For Rust, express the same domain with an enum
and an exhaustive match:

```rust
enum State {
    Running,
    Stopped,
}

fn state_label(state: State) -> &'static str {
    match state {
        State::Running => "Running",
        State::Stopped => "Stopped",
    }
}
```

Use data-carrying variants when a state's payload differs. Do not encode mutually
exclusive states as unrelated booleans or introduce a new type for every local value.

## Make the main path easy to follow

Bad: each precondition pushes the useful operation further to the right.

```ts
type Packet = { readable: boolean; bytes: Uint8Array };

function readableBytes(packet: Packet | undefined): Uint8Array | undefined {
  if (packet !== undefined) {
    if (packet.readable) {
      return packet.bytes;
    }
  }
  return undefined;
}
```

Good: guard clauses expose the same preconditions without nesting the result.

```ts
function readableBytes(packet: Packet | undefined): Uint8Array | undefined {
  if (packet === undefined) return undefined;
  if (!packet.readable) return undefined;
  return packet.bytes;
}
```

Keep error precedence, cleanup and resource ownership unchanged when flattening
real code. Early returns are valid, including Rust `?` and Go error returns. A
helper should name a meaningful operation; moving each branch into a one-line
helper only relocates the reading burden.

## Preserve hot-loop costs

Bad for an allocation-sensitive loop: this creates an intermediate array solely
to visit the matching packets.

```ts
function appendReadable(packets: readonly Packet[], output: Packet[]): void {
  packets.filter((packet) => packet.readable).forEach((packet) => output.push(packet));
}
```

Good for the same operation: a direct loop performs one pass without an intermediate
array. Keep its branch even if a scoring rule prefers a chain of callbacks.

```ts
function appendReadable(packets: readonly Packet[], output: Packet[]): void {
  for (const packet of packets) {
    if (!packet.readable) continue;
    output.push(packet);
  }
}
```

These examples assume `packets` and `output` are distinct arrays and ordinary
packet data; preserve the actual caller's aliasing and mutation contract. Existing
buffer reuse, atomic ordering, lazy loading and resource lifetimes matter more than
a smaller complexity number. Use the relevant tests and measurements when changing
these properties; do not assume a metric improvement also improves performance.

## Use the feedback loop

1. Read the affected implementation and run `bun run codequality` before editing.
2. Make the behavior change or meaningful simplification, then run the relevant
   tests and existing quality gates.
3. Run `bun run codequality --base origin/main` after editing. Start with functions
   in changed files: inspect matched before/after scores, then new, removed and
   unmatched functions. The section includes unchanged bodies in changed files;
   matching does not infer renames or extractions. Explain material score changes
   in the context of the actual diff, and use the production/test/tooling,
   language/module breakdowns and project trends as background. For a dirty tree,
   inspect current paths locally; commit-pinned current links are unavailable.
   If a preview is abbreviated, read the full `codequality-report` CI artifact or
   save the complete tables locally with `--report-dir <directory>`.
4. Keep justified complexity visible. Do not weaken gates, exclude owned files,
   add allowances or create pointless abstractions to improve the report.

A lower score is a review prompt, not proof of better code. Check behavior,
architecture, lifecycle transitions, cleanup, storage consistency, resource
accounting and test usefulness with the relevant existing checks and runtime
budgets. Consider additional test techniques only when they address a concrete
gap; the complexity report does not establish those properties.
