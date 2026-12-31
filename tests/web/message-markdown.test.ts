import { expect, test } from "bun:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  createFauxCore,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai/providers/faux";
import { parseMessageMarkdown } from "../../src/shared/markdown/index.js";
import {
  createStreamReveal,
  planLiveReveal,
  planSettledReveal,
  splitRevealChunks,
} from "../../web/stream-reveal.js";

// Regression: #4497 A long streamed sentence broke into two paragraphs before and during completion.
test("the durable reply keeps its paragraph while streaming and settling", async () => {
  const reply =
    "Durable answer: the command printed two ticks. " +
    "It ran in the work directory. ".repeat(12) +
    "This sentence streams slowly so the live answer shows.";
  const slot = { state: createStreamReveal(), settledChunks: null };
  const render = (chunks: string[]) =>
    chunks.map((chunk) => parseMessageMarkdown(chunk)).join("");
  const provider = createFauxCore({
    tokenSize: { min: 25, max: 25 },
    tokensPerSecond: 20_000,
  });
  provider.setResponses([fauxAssistantMessage(reply)]);
  const stream = provider.stream(
    provider.getModel(),
    normalizeContext({
      messages: [
        { role: "user", content: "List the files.", timestamp: Date.now() },
      ],
    }),
  );
  let received = "";
  for await (const event of stream) {
    if (event.type !== "text_delta") continue;
    received += event.delta;
    const live = planLiveReveal(slot.state, received, !slot.state.received);
    if (!live.instant)
      expect(render(splitRevealChunks(live.display, true))).toBe(
        parseMessageMarkdown(live.display),
      );
  }
  const settled = planSettledReveal(slot, received)!;
  expect(render(settled.chunks)).toBe(parseMessageMarkdown(reply));
});

// test-check-allow: T9 Active HTML must remain escaped literal prose.
test("HTML blocks, raw-text elements and attributes render as literal prose", () => {
  const html = parseMessageMarkdown(
    'A<br>B<BR/>C<Br />D<br >E<br class="x">F `<br>`\n\n<br>\nNext\nline  \ntwo\\\nthree\n\n<title>Heading</title>\n\nAfter the heading.\n\n<script>alert(1)</script>\n\n<img src="/bad" onerror="bad()">',
  );
  expect(html).toContain(
    "A<br>B<br>C<br>D&lt;br &gt;E&lt;br class=&quot;x&quot;&gt;F <code>&lt;br&gt;</code>",
  );
  expect(html).toContain("<p><br><br>Next<br>line<br>two<br>three</p>");
  expect(html).toContain("&lt;title&gt;Heading&lt;/title&gt;");
  expect(html).toContain("After the heading.");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).toContain(
    "&lt;img src=&quot;/bad&quot; onerror=&quot;bad()&quot;&gt;",
  );
});
