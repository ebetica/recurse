// Keep large Markdown scans off the request thread.
export function checkMarkdown(
  bytes: ArrayLike<number>,
  module = new URL("./markdown_check.worker.ts", import.meta.url).href,
) {
  return scan<string | null>(module, bytes);
}

export function matchMarkdownQuote(bytes: ArrayLike<number>, quote: string) {
  return scan<{ found: boolean; candidates: number }>(
    new URL("../../../web/document-quote.worker.ts", import.meta.url).href,
    bytes,
    quote,
  );
}

async function scan<T>(
  module: string,
  bytes: ArrayLike<number>,
  quote?: string,
) {
  const worker = new Worker(module);
  try {
    return await new Promise<T>((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.addEventListener("close", () =>
        reject(new Error("the Markdown check stopped before it finished")),
      );
      const copy = new Uint8Array(bytes);
      worker.postMessage(quote === undefined ? copy : { bytes: copy, quote }, [
        copy.buffer,
      ]);
    });
  } finally {
    worker.terminate();
  }
}
