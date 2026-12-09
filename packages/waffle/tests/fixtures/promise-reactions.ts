import { replaceNativeProperty } from "./native-property.ts";

export interface ThenReactions {
  /** Number of `then` subscriptions since instrumentation. */
  reactions(): number;
  /** Removes the instrumentation, restoring the native `then` and `constructor`. */
  restore(): void;
}

/**
 * Counts every reaction subscribed to a native promise through its own `then`. With
 * `foreignConstructor`, `await` and `Promise.race` stop adopting it as a native promise and
 * subscribe through `then` as well.
 */
export function countThenReactions<T>(
  promise: Promise<T>,
  options: { readonly foreignConstructor?: boolean } = {},
): ThenReactions {
  let reactions = 0;
  const then = promise.then;
  const restores = [
    replaceNativeProperty(promise, "then", {
      writable: true,
      value: function (this: Promise<T>, ...args: unknown[]) {
        reactions++;
        return Reflect.apply(then, this, args);
      },
    }),
  ];
  if (options.foreignConstructor)
    restores.push(replaceNativeProperty(promise, "constructor", { writable: true, value: Object }));
  return {
    reactions: () => reactions,
    restore: () => {
      for (const restore of restores) restore();
    },
  };
}
