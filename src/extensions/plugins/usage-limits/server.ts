// Subscription usage limits from model responses Recurse already receives:
// Claude's anthropic-ratelimit-unified-* headers, ChatGPT's x-codex-* headers
// or codex.rate_limits events. It sends no requests and fails none; the latest
// values per login sit beside Pi's auth.json, with no credentials.
import { rename, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServer, Points } from "recurse/plugin";

type UsageProvider = "anthropic" | "openai-codex";
const PROVIDERS: readonly UsageProvider[] = ["anthropic", "openai-codex"];

type UsageSnapshot = NonNullable<
  Parameters<Points["provider.status"]>[1]["usage_limits"]
>;
type UsageWindow = UsageSnapshot["windows"][number];

type Headers = Record<string, string | undefined>;

const number = (value: unknown): number =>
  typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : NaN;

function usageWindow(
  minutes: unknown,
  usedPercent: number,
  resetSeconds: number,
): UsageWindow[] {
  const length = number(minutes);
  if (!(length > 0) || !Number.isFinite(usedPercent)) return [];
  return [
    {
      minutes: length,
      used_percent: usedPercent,
      resets_at: Number.isFinite(resetSeconds) ? resetSeconds * 1000 : null,
    },
  ];
}

/** Claude's 5-hour and weekly windows; utilization is a fraction, resets are
 * epoch seconds. Responses the limiter did not rate carry no status. */
function claudeWindows(headers: Headers): UsageWindow[] {
  const field = (name: string) =>
    headers[`anthropic-ratelimit-unified-${name}`];
  if (!field("status")) return [];
  return (
    [
      ["5h", 300],
      ["7d", 10080],
    ] as const
  ).flatMap(([claim, minutes]) =>
    usageWindow(
      minutes,
      number(field(`${claim}-utilization`)) * 100,
      number(field(`${claim}-reset`)),
    ),
  );
}

/** ChatGPT's primary and secondary windows: used percent, window length in
 * minutes, and reset as epoch seconds or seconds after the response. */
function chatGptWindows(headers: Headers, now: number): UsageWindow[] {
  return ["primary", "secondary"].flatMap((slot) => {
    const field = (name: string) => number(headers[`x-codex-${slot}-${name}`]);
    const after = field("reset-after-seconds");
    return usageWindow(
      field("window-minutes"),
      field("used-percent"),
      Number.isFinite(field("reset-at"))
        ? field("reset-at")
        : now / 1000 + after,
    );
  });
}

/** The default `codex` limit of a ChatGPT `codex.rate_limits` stream event. */
function chatGptEventWindows(event: unknown): UsageWindow[] {
  const data = event as {
    type?: unknown;
    metered_limit_name?: unknown;
    limit_name?: unknown;
    rate_limits?: Record<string, Record<string, unknown> | null | undefined>;
  } | null;
  if (data?.type !== "codex.rate_limits") return [];
  const limit = data.metered_limit_name ?? data.limit_name;
  if (limit !== undefined && limit !== null && limit !== "codex") return [];
  return ["primary", "secondary"].flatMap((slot) => {
    const window = data.rate_limits?.[slot];
    return window
      ? usageWindow(
          window.window_minutes,
          number(window.used_percent),
          number(window.reset_at),
        )
      : [];
  });
}

/** The latest usage limits per subscription login, kept in `file`. */
class UsageLimits {
  /** Each login's latest snapshot; null once its login changed. */
  private readonly latest = new Map<UsageProvider, UsageSnapshot | null>();
  /** Each provider's login changes since startup. */
  private readonly logins = new Map<UsageProvider, number>();
  /** Credential changes running per provider; none records meanwhile. */
  private readonly changing = new Map<UsageProvider, number>();
  private loaded: Promise<void> | undefined;
  private saving: Promise<void> | undefined;
  private again = false;

  constructor(private readonly file: string) {}

  /** The provider's current login, to pass back to record(). */
  login(provider: UsageProvider): number {
    return this.logins.get(provider) ?? 0;
  }

  /** Record what a response reports; a request sent under an earlier
   * `login` reports nothing. */
  record(provider: UsageProvider, windows: UsageWindow[], login: number): void {
    if (
      windows.length === 0 ||
      login !== this.login(provider) ||
      this.changing.has(provider)
    )
      return;
    this.latest.set(provider, { checked_at: Date.now(), windows });
    this.save().catch(() => undefined);
  }

  async changed(provider: UsageProvider, when: "before" | "after") {
    const active =
      (this.changing.get(provider) ?? 0) + (when === "before" ? 1 : -1);
    if (active > 0) this.changing.set(provider, active);
    else this.changing.delete(provider);
    this.logins.set(provider, this.login(provider) + 1);
    this.latest.set(provider, null);
    await this.save().catch(() => rm(this.file, { force: true }));
  }

  async read(provider: UsageProvider): Promise<UsageSnapshot | undefined> {
    await this.load();
    return this.latest.get(provider) ?? undefined;
  }

  private load(): Promise<void> {
    this.loaded ??= readFile(this.file, "utf8")
      .then((text) => {
        const stored = JSON.parse(text) as Record<string, UsageSnapshot>;
        for (const provider of PROVIDERS) {
          const snapshot = stored?.[provider];
          if (
            !this.latest.has(provider) &&
            typeof snapshot?.checked_at === "number" &&
            Array.isArray(snapshot.windows)
          )
            this.latest.set(provider, snapshot);
        }
      })
      .catch(() => undefined);
    return this.loaded;
  }

  /** One write at a time; a change during a write writes once more. Rejects
   * when the file could not be written. */
  private save(): Promise<void> {
    if (this.saving) {
      this.again = true;
      return this.saving;
    }
    const saving = (async () => {
      try {
        await this.load();
        do {
          this.again = false;
          const tmp = `${this.file}.tmp`;
          await writeFile(
            tmp,
            JSON.stringify(Object.fromEntries(this.latest)) + "\n",
            { mode: 0o600 },
          );
          await rename(tmp, this.file);
        } while (this.again);
      } finally {
        this.saving = undefined;
      }
    })();
    this.saving = saving;
    return saving;
  }
}

export default function usageLimits(plugin: PluginServer) {
  const limits = new UsageLimits(join(plugin.agentDir, "usage-limits.json"));
  plugin.on("provider.changed", async ({ provider, when }) => {
    if (provider === "anthropic" || provider === "openai-codex")
      await limits.changed(provider, when);
  });
  plugin.wrap("provider.status", (next) => async (provider, status) => {
    const value = await next(provider, status);
    if (
      (provider !== "anthropic" && provider !== "openai-codex") ||
      ("subscription" in value && value.subscription !== "signed_in")
    )
      return value;
    const usage = await limits.read(provider);
    return usage ? { ...value, usage_limits: usage } : value;
  });
  plugin.wrap("model.request", (next) => (request) => {
    const {
      model: { provider },
      options,
    } = request;
    if (provider !== "anthropic" && provider !== "openai-codex")
      return next(request);
    const login = limits.login(provider);
    const observe = (windows: () => UsageWindow[]) => {
      try {
        if (!plugin.signal.aborted) limits.record(provider, windows(), login);
      } catch {
        // Invariant: An unreadable limit never fails the model call.
      }
    };
    return next({
      ...request,
      options: {
        ...options,
        onResponse(response, actual) {
          if (response.status < 400)
            observe(() =>
              provider === "anthropic"
                ? claudeWindows(response.headers)
                : chatGptWindows(response.headers, Date.now()),
            );
          return options?.onResponse?.(response, actual);
        },
        ...(provider === "openai-codex" && {
          onProviderStreamEvent(event, actual) {
            observe(() => chatGptEventWindows(event));
            return options?.onProviderStreamEvent?.(event, actual);
          },
        }),
      },
    });
  });
}
