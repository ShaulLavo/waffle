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
  const restoreThen = replaceNativeProperty(promise, "then", {
    writable: true,
    value: function (this: Promise<T>, ...args: unknown[]) {
      reactions++;
      return Reflect.apply(then, this, args);
    },
  });
  let restoreConstructor = () => {};
  try {
    if (options.foreignConstructor)
      restoreConstructor = replaceNativeProperty(promise, "constructor", {
        writable: true,
        value: Object,
      });
  } catch (error) {
    // Install fully or not at all: a caller that never received `restore` cannot undo `then`.
    restoreThen();
    throw error;
  }
  return {
    reactions: () => reactions,
    restore: () => {
      try {
        restoreConstructor();
      } finally {
        restoreThen();
      }
    },
  };
}
