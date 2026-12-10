// Mask one credential in output that is reported in chunks.
/**
 * Streamed output with every `hidden` occurrence masked. A tail that could
 * start the value waits for the next chunk; the final result is masked whole.
 */
export function maskedStream(
  hidden: string | undefined,
  emit: (text: string) => void,
) {
  let held = "";
  return (chunk: string) => {
    if (!hidden) return emit(chunk);
    const text = (held + chunk).replaceAll(hidden, "[redacted]");
    let keep = Math.min(hidden.length - 1, text.length);
    while (keep > 0 && !text.endsWith(hidden.slice(0, keep))) keep--;
    held = text.slice(text.length - keep);
    if (text.length > keep) emit(text.slice(0, text.length - keep));
  };
}
