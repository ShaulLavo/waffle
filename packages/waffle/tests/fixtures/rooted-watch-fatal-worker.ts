import "../../browser/fs-worker.js";

const trigger = new BroadcastChannel("test-rooted-watch-worker-failure");
trigger.onmessage = () => {
  trigger.close();
  throw new Error("rooted watch worker failure");
};
