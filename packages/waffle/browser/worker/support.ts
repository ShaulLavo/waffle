const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<Int32Array | null>) => void;
  postMessage(message: true): void;
};

scope.onmessage = ({ data }) => {
  if (data) Atomics.add(data, 0, 1);
  scope.postMessage(true);
};
