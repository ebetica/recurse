import { expect, test } from "bun:test";
import recorded from "./fixtures/steered-user-rows.json";
import { rowsToTurns } from "../../web/row-thread-state/row-thread";
import { turnGroupBlocks } from "../../web/thread-render/turn-groups";
import { boundaryDisplayedReply } from "../../web/thread-render/activity-boundary";
import { visibleAssistant } from "../../web/thread-render/turn-view";
import type { ViewBlock } from "../../web/row-thread-state/view-blocks";

test("recorded Coordinator steering stays inside the user run until its final reply", () => {
  const blocks = turnGroupBlocks(
    rowsToTurns(recorded as unknown as ViewBlock[]),
    null,
  );
  expect(blocks).toHaveLength(2);
  const user = blocks[0];
  expect(user.userAnchored).toBeTrue();
  expect(
    user.slices.flatMap((slice) =>
      slice.segment.user.map((entry) => entry.offset),
    ),
  ).toEqual([13244, 13251]);
  expect(
    user.slices
      .filter((slice) => slice.assistantVisible)
      .map((slice) => visibleAssistant(slice.segment.assistant)?.id)
      .filter(Boolean),
  ).toEqual(["row:recorded-6"]);
  expect(boundaryDisplayedReply(user)?.id).toBe("row:recorded-6");
  expect(
    blocks[1].slices.flatMap((slice) =>
      slice.segment.user.map((entry) => entry.offset),
    ),
  ).toEqual([13258, 13266]);
});
