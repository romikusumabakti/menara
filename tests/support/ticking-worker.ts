// A worker that never answers and says on a channel that it still runs, so a
// test can tell a terminated thread from one that was only given up on.
declare const self: Worker;
self.onmessage = () => {
  const channel = new BroadcastChannel("ticking-worker");
  setInterval(() => channel.postMessage("tick"), 10);
};

export {};
