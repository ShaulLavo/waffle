export function poisonMessageChannel(): () => void {
  const NativeChannel = globalThis.MessageChannel;
  Reflect.set(
    globalThis,
    "MessageChannel",
    class {
      constructor() {
        throw new Error("guest MessageChannel used by host transport");
      }
    },
  );
  return () => {
    globalThis.MessageChannel = NativeChannel;
  };
}
