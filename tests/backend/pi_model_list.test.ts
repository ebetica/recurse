import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../../src/config";
import { EFFORT_LEVELS } from "../../src/shared/effort_levels";
import { TEST_PI_MODELS, seedPiModelList } from "./pi_model_list_fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function makeConfig(authed: () => Iterable<string> = () => []): Config {
  const root = mkdtempSync(join(tmpdir(), "pi-model-list-"));
  roots.push(root);
  return new Config({
    env: { CHAT_DATA_DIR: join(root, "data"), HOME: join(root, "home") },
    authenticatedProviders: authed,
  });
}

const listText = (config: Config) =>
  readFileSync(config.paths.PI_MODEL_LIST_FILE, "utf8");

test("the stored list follows route order and a bad entry keeps the old list", async () => {
  const config = makeConfig();
  const stored = await config.models.setPiModelList([
    { provider: "openrouter", id: "vendor/m", name: "M", context_window: 9 },
    { provider: "anthropic", id: "a", name: "A", context_window: 5 },
  ]);
  expect(stored).toBe(2);
  expect(config.models.chatModels().map((option) => option.id)).toEqual([
    "anthropic/claude-opus-5-6",
    "anthropic/a",
    "openrouter/vendor/m",
  ]);
  const before = listText(config);
  await expect(
    config.models.setPiModelList([
      { provider: "anthropic", id: "b", name: "", context_window: 5 },
    ]),
  ).rejects.toThrow("invalid Pi model list entry");
  await expect(
    config.models.setPiModelList([
      { provider: "not-a-route", id: "b", name: "B", context_window: 5 },
    ]),
  ).rejects.toThrow("invalid Pi model list entry");
  expect(listText(config)).toBe(before);
});

test("login and logout change the shown routes at once, with no relist", () => {
  let authed = ["anthropic"];
  const config = makeConfig(() => authed);
  seedPiModelList(config.paths.CONFIG_DIR);
  const stat = () => statSync(config.paths.PI_MODEL_LIST_FILE).mtimeMs;
  const before = [listText(config), stat()];
  const shown = () =>
    new Set(config.models.authedChatModels().map((option) => option.provider));
  expect(shown()).toEqual(new Set(["Claude"]));
  expect(config.levels.resolveEffortLevel(3)).toEqual([
    "anthropic/claude-sonnet-5-6",
    "medium",
  ]);
  authed = ["anthropic", "openai-codex"];
  expect(shown()).toEqual(new Set(["Claude", "ChatGPT subscription"]));
  const ladder = () =>
    EFFORT_LEVELS.map((level) => config.levels.resolveEffortLevel(level));
  expect(ladder()).toEqual([
    ["openai-codex/gpt-6-luna", "high"],
    ["openai-codex/gpt-6.2-sol", "low"],
    ["openai-codex/gpt-6.3-astra", "medium"],
    ["anthropic/claude-opus-5-6", "high"],
    ["anthropic/claude-opus-5-6", "xhigh"],
    ["anthropic/claude-fable-5-2", "high"],
  ]);
  authed = ["openai-codex"];
  expect(shown()).toEqual(new Set(["ChatGPT subscription"]));
  expect(ladder()).toEqual([
    ["openai-codex/gpt-6-luna", "high"],
    ["openai-codex/gpt-6.1-terra", "high"],
    ["openai-codex/gpt-6.2-sol", "medium"],
    ["openai-codex/gpt-6.3-astra", "medium"],
    ["openai-codex/gpt-6.3-astra", "high"],
    ["openai-codex/gpt-6.3-astra", "xhigh"],
  ]);
  expect([listText(config), stat()]).toEqual(before);
});

test("a stored ladder id Pi no longer lists is kept and marked unreachable", async () => {
  const config = makeConfig(() => ["anthropic"]);
  seedPiModelList(config.paths.CONFIG_DIR);
  const ladder = {
    version: 1,
    default_level: 3,
    levels: Object.fromEntries(
      EFFORT_LEVELS.map((level) => [
        String(level),
        {
          model:
            level === 2
              ? "anthropic/claude-gone-4"
              : "anthropic/claude-opus-5-5",
          reasoning: "high",
        },
      ]),
    ),
  };
  const text = JSON.stringify(ladder);
  writeFileSync(config.paths.EFFORT_LEVELS_FILE, text);
  expect(config.levels.resolveEffortLevel(3)).toEqual([
    "anthropic/claude-opus-5-5",
    "high",
  ]);
  expect(config.levels.effortLevels()[2]).toEqual({
    model: "anthropic/claude-gone-4",
    reasoning: "high",
  });
  expect(config.levels.effortLevelReachability()[2]!.reason).toBe(
    "level 2 model anthropic/claude-gone-4 is not in Pi's model list",
  );
  expect(readFileSync(config.paths.EFFORT_LEVELS_FILE, "utf8")).toBe(text);
  const edited = structuredClone(ladder);
  edited.levels["4"]!.reasoning = "low";
  expect(await config.levels.setEffortLevels(edited)).toMatchObject({
    levels: { "2": { model: "anthropic/claude-gone-4" } },
  });
  edited.levels["3"]!.model = "anthropic/claude-gone-4";
  await expect(config.levels.setEffortLevels(edited)).rejects.toThrow(
    "unsupported model for effort level 3",
  );
});

test("custom providers follow Pi's routes", () => {
  const config = makeConfig();
  seedPiModelList(config.paths.CONFIG_DIR, TEST_PI_MODELS.slice(0, 1));
  writeFileSync(
    config.paths.MODEL_PROVIDERS_FILE,
    JSON.stringify({
      providers: {
        mine: {
          base_url: "https://example.test/v1",
          env_key: "MINE_KEY",
          wire_api: "responses",
          models: [{ id: "m1" }],
        },
      },
    }),
  );
  expect(config.models.chatModels().map((option) => option.id)).toEqual([
    "anthropic/claude-opus-5-6",
    "anthropic/claude-opus-5",
    "mine/m1",
  ]);
});

test("a list of hundreds of models is built once, not per call", async () => {
  const config = makeConfig(() => ["openrouter"]);
  await config.models.setPiModelList(
    Array.from({ length: 500 }, (_, n) => ({
      provider: "openrouter",
      id: `vendor/m${n}`,
      name: `M${n}`,
      context_window: 1000,
    })),
  );
  expect(config.models.chatModels()).toHaveLength(501);
  expect(config.models.chatModels()).toHaveLength(501);
  expect(config.models.authedChatModels()).toHaveLength(500);

  config.models.chatModels()[1]!.label = "edited";
  expect(config.models.chatModels()[1]!.label).toBe("M0");
});
