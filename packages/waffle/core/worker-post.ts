/**
 * Worker `postMessage` functions that either deliver a message or throw before sending anything,
 * so a synchronous throw proves the message was not sent. The host's own `Worker` post is one;
 * Node's `NodeWorker` (adapter/node-worker.ts) registers its own. An embedder's wrapper is not
 * one: a throw there may follow a partial send.
 */
const sendOrThrowPosts = new WeakSet<Function>();

const hostWorkerPost = (globalThis as { Worker?: typeof Worker }).Worker?.prototype.postMessage;
if (hostWorkerPost) sendOrThrowPosts.add(hostWorkerPost);

/** Records `post` as a Worker post that sends the whole message or throws without sending. */
export function registerSendOrThrowPost(post: Function): void {
  sendOrThrowPosts.add(post);
}

/** Whether a synchronous throw from `post` proves nothing was sent. */
export function postSendsOrThrows(post: unknown): boolean {
  return typeof post === "function" && sendOrThrowPosts.has(post);
}
