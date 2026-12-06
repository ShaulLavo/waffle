/** Page side of fixtures/lock-attacker-worker.ts: a same-origin guest Worker taking lock names. */
export interface LockAttacker {
  /** Acts on at most `limit` held `kind` locks whose names start with the prefix; resolves with them. */
  order(
    action: "steal" | "hold" | "queue" | "release",
    kind: "exit" | "anchor",
    limit?: number,
  ): Promise<string[]>;
  stop(): void;
}

/** `url` serves the attacker Worker; `prefix` selects the names it looks for. */
export function lockAttacker(url: string, prefix: string): LockAttacker {
  const worker = new Worker(url, { type: "module" });
  const replies = new Map<number, (names: string[]) => void>();
  let nextId = 0;
  worker.onmessage = (event: MessageEvent<{ id: number; names: string[] }>) => {
    replies.get(event.data.id)?.(event.data.names);
    replies.delete(event.data.id);
  };
  return {
    order: (action, kind, limit) =>
      new Promise((resolve) => {
        const id = nextId++;
        replies.set(id, resolve);
        worker.postMessage({ id, prefix, action, kind, limit });
      }),
    stop: () => worker.terminate(),
  };
}
