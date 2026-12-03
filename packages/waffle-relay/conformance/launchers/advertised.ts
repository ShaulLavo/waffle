// Discovery answers with no endpoint while a certificate rotation replaces it. Readiness means a
// usable endpoint is advertised, so ask again each time the relay reports one serving.
export async function advertisedEndpoint(
  discover: (signal: AbortSignal) => Promise<string | undefined>,
  serving: (signal: AbortSignal) => Promise<unknown>,
  ms: number,
): Promise<string> {
  const signal = AbortSignal.timeout(ms);
  try {
    for (;;) {
      // Listen before asking: a rotation can finish between the answer and the wait.
      const next = serving(signal);
      void next.catch(() => {});
      const url = await discover(signal);
      if (url) return url;
      await next;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`no WebTransport endpoint advertised within ${ms} ms`, { cause: error });
  }
}
