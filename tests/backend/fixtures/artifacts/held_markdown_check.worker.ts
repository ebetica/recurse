declare const self: Worker;

const gate = new BroadcastChannel("markdown-check-gate");
self.onmessage = async ({ data }: MessageEvent) => {
  const released = new Promise((resolve) => (gate.onmessage = resolve));
  gate.postMessage("held");
  await released;
  gate.close();
  await import("../../../../src/shared/markdown/markdown_check.worker.ts");
  self.onmessage!({ data } as MessageEvent);
};
