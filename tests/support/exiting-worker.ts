// A worker that ends without a message or an error.
declare const self: Worker;
self.onmessage = () => {
  process.exit(0);
};

export {};
