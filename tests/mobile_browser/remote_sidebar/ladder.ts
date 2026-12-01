import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import type { Page } from "playwright";
import { focusComposer } from "../app_page";
import type { ApiClient } from "../api_client";
import { loadRecording } from "../../backend/fixtures/model_response/replay";

type RemoteLadder = Awaited<ReturnType<typeof seedRemoteLadder>>;

export async function seedRemoteLadder(
  homeApi: ApiClient,
  remoteApi: ApiClient,
) {
  const homeLadder = await homeApi.get("api/settings/effort-levels");
  const remoteLadder = await remoteApi.get("api/settings/effort-levels");
  const defaultLevel: number = remoteLadder.default_level;
  expect(defaultLevel).toBeLessThan(4);
  const remoteReasoning = ["low", "medium", "high"].find(
    (reasoning) => reasoning !== homeLadder.levels["4"].reasoning,
  )!;
  const remoteDefault = [1, 2, 3].find(
    (level) => level !== homeLadder.default_level && level !== defaultLevel,
  )!;
  const recording = await loadRecording();
  remoteLadder.levels["4"] = {
    model: `${recording.provider}/${recording.requestedModel}`,
    reasoning: remoteReasoning,
  };
  remoteLadder.levels[String(remoteDefault)] =
    remoteLadder.levels[String(defaultLevel)];
  await remoteApi.post("api/settings/effort-levels", {
    levels: remoteLadder.levels,
    default_level: defaultLevel,
  });
  const { models: remoteModels } = await remoteApi.get(
    "api/settings/effort-levels",
  );
  const labelFor = (models: { id: string; label: string }[], id: string) =>
    models.find((model) => model.id === id)!.label;
  const remoteLabel = labelFor(remoteModels, remoteLadder.levels["4"].model);
  expect(remoteLabel).not.toBe(
    labelFor(homeLadder.models, homeLadder.levels["4"].model),
  );
  const reason =
    remoteReasoning.charAt(0).toUpperCase() + remoteReasoning.slice(1);
  return { remoteLadder, remoteDefault, remoteLabel, reason };
}

export async function pickLevel4(
  page: Page,
  ladder: RemoteLadder,
  owner: "draft" | "conversation",
) {
  const { remoteLabel, reason } = ladder;
  const saved = owner === "conversation";
  const description = `${remoteLabel} · ${reason}`;
  await browserExpect(page.locator("#model-row")).toHaveClass(/\bon\b/);
  await browserExpect(page.locator("#model-row")).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  const trigger = page.locator("#model-trigger");
  const range = page.locator("#effort-range");
  if (saved) await focusComposer(page);
  await trigger.click();
  await range.focus();
  const current = Number(await range.inputValue());
  for (let step = 0; step < Math.abs(4 - current); step++)
    await range.press(current < 4 ? "ArrowRight" : "ArrowLeft");
  await browserExpect(range).toHaveValue("4");
  await browserExpect(range).toHaveAttribute(
    "aria-valuetext",
    `Level 4: ${description}`,
  );
  await browserExpect(page.locator("#effort-model")).toHaveText(
    `${remoteLabel} ${reason}`,
  );
  await browserExpect(trigger.locator(".model-name")).toHaveText(
    remoteLabel.replace(/^Claude /, ""),
  );
  const pending = saved ? "switches on your next message; " : "";
  await browserExpect(trigger).toHaveAttribute(
    "aria-label",
    `Level 4: ${description}: ${pending}choose effort level`,
  );
}
