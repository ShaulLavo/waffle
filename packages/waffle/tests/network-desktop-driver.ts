import { PlaywrightDriver } from "@waffle-os/runtime/testing/page-runner/playwright";

const snapshot = `return (async()=>{
  const registrations=await navigator.serviceWorker.getRegistrations();
  const root=registrations.find(r=>r.scope===location.origin+'/');
  if(!root?.active)throw Error('Foreign root sentinel disappeared');
  const channel=new MessageChannel();
  const identity=new Promise(resolve=>channel.port1.onmessage=e=>{channel.port1.close();resolve(e.data)});
  root.active.postMessage('identity',[channel.port2]);
  return JSON.stringify({scope:root.scope,script:root.active.scriptURL,identity:await identity,keys:(await caches.keys()).sort()});
})()`;
/** The page read that polls the sentinel observation started by `capture`. */
export const sentinelPoll = "return window.__networkSentinel";
/** The normal positive command also proves that unrelated root storage survives each phase. */
export class NetworkDesktopDriver extends PlaywrightDriver {
  private before: string | undefined;
  /** The stop-time snapshot that matched the one taken before the first navigation. */
  verified: string | undefined;
  override async navigate(url: string, signal: AbortSignal): Promise<void> {
    if (this.before === undefined) {
      await super.navigate(new URL("/foreign.html", url).href, signal);
      this.before = await this.capture(
        `const r=await navigator.serviceWorker.register('/sentinel-sw.js',{scope:'/'});
        while(r.active?.state!=='activated')await new Promise(resolve=>setTimeout(resolve,5));
        await caches.open('foreign-sentinel-'+crypto.randomUUID());
        ${snapshot}`,
        signal,
      );
    }
    return super.navigate(url, signal);
  }
  private async capture(source: string, signal: AbortSignal): Promise<string> {
    await this.script(
      `window.__networkSentinel = {kind:'pending'};
      void (async()=>{${source}})().then(
        value=>window.__networkSentinel={kind:'done',value},
        error=>window.__networkSentinel={kind:'failed',detail:String(error)});
      return null;`,
      signal,
    );
    for (;;) {
      signal.throwIfAborted();
      const state = await this.script(sentinelPoll, signal);
      signal.throwIfAborted();
      if (!state || typeof state !== "object" || !("kind" in state))
        throw new Error("Missing sentinel observation");
      if (state.kind === "done" && "value" in state && typeof state.value === "string")
        return state.value;
      if (state.kind === "failed" && "detail" in state) throw new Error(String(state.detail));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  /**
   * Proves that unrelated root storage survived while the session is still live. The suite host
   * bounds this and reports a failure as cleanup verification, separately from browser shutdown.
   */
  async verifyBeforeStop(signal: AbortSignal): Promise<void> {
    if (this.before === undefined) throw new Error("Foreign root sentinel was never captured");
    const after = await this.capture(snapshot, signal);
    signal.throwIfAborted();
    if (after !== this.before)
      throw new Error("Foreign root registration, active Worker UUID or cache keys changed");
    this.verified = after;
    console.log(JSON.stringify({ ownership: "network foreign root unchanged", snapshot: after }));
  }
}
