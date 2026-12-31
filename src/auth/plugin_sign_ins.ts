// Settings owns plugin sign-ins in the same Pi file and under the same lock as
// built-ins. '$' can't start a provider ID; '.' can't occur in a plugin name.
import type { CredentialStore, OAuthCredential } from "@earendil-works/pi-ai";
import { refreshStoredOAuthCredential } from "../../node_modules/@earendil-works/pi-ai/dist/auth/resolve.js";
import { abortable, anyAbortSignal } from "../utils";
import type { ModelProvider, ProviderToken } from "../plugin";

const prefix = (plugin: string) => `$recurse.plugin.${plugin}.`;
function credential(token: ProviderToken): OAuthCredential {
  const { access, refresh, expires } = token;
  if (
    typeof access !== "string" ||
    !access ||
    (refresh !== undefined && (typeof refresh !== "string" || !refresh)) ||
    (expires !== undefined && !Number.isFinite(expires))
  )
    throw new Error("Invalid sign-in");
  // Pi requires a nonempty refresh string even for a non-renewable token.
  return {
    type: "oauth",
    access,
    refresh: refresh ? `1${refresh}` : "0",
    expires: expires ?? Number.MAX_SAFE_INTEGER,
  };
}

type Pending = {
  attempt: string;
  stop: AbortController;
  state?: string;
  device?: boolean;
  busy?: boolean;
};
export class ProviderSignIns {
  private readonly pending = new Map<string, Pending>();
  private saved = new Set<string>();
  constructor(
    private readonly file: CredentialStore & {
      deletePrefix?(prefix: string): Promise<void>;
    },
  ) {}
  async load() {
    this.saved = new Set(
      (await this.file.list()).map(({ providerId }) => providerId),
    );
  }
  async remove(plugin: string) {
    await this.file.deletePrefix?.(prefix(plugin));
    for (const id of this.saved)
      if (id.startsWith(prefix(plugin))) this.saved.delete(id);
  }
  private cancel(id: string) {
    this.pending.get(id)?.stop.abort();
    this.pending.delete(id);
  }
  provider(
    plugin: string,
    name: string,
    active: AbortSignal,
    during: <T>(fn: () => T) => T,
    link: ModelProvider["signIn"],
  ) {
    const id = prefix(plugin) + name;
    const save = async (token: ProviderToken, signal: AbortSignal) => {
      const entry = credential(token);
      await this.file.modify(id, async () => entry, { signal });
      this.saved.add(id);
    };
    return {
      owner: plugin,
      link: !!link,
      configured: () => this.saved.has(id),
      resolve: async (caller: AbortSignal) => {
        const signal = anyAbortSignal([caller, active]);
        try {
          signal.throwIfAborted();
          const saved = await this.file.read(id, { signal });
          if (saved?.type !== "oauth") return;
          if (saved.expires > Date.now()) return saved.access;
          const fresh = await abortable(
            refreshStoredOAuthCredential(
              this.file,
              id,
              {
                name,
                async login() {
                  throw new Error();
                },
                async toAuth(token) {
                  return { apiKey: token.access };
                },
                async refresh(current, timeout) {
                  if (!link?.refresh || current.refresh === "0")
                    throw new Error();
                  const previous = current.refresh.slice(1);
                  const token = await abortable(
                    during(() => link.refresh!(previous, timeout)),
                    timeout,
                  );
                  return credential({
                    ...token,
                    refresh: token.refresh ?? previous,
                  });
                },
              },
              (current) => current.expires <= Date.now(),
              signal,
            ),
            signal,
          );
          if (fresh && fresh.expires > Date.now()) return fresh.access;
        } catch {
          signal.throwIfAborted();
        }
        throw new Error(`Sign in again to ${name} in Settings.`);
      },
      change: async (
        action: "key" | "start" | "code" | "poll" | "cancel" | "logout",
        value: string | undefined,
        caller: AbortSignal,
        attempt?: string,
      ) => {
        const signal = anyAbortSignal([caller, active]);
        signal.throwIfAborted();
        if (!this.file.deletePrefix) throw new Error();
        if (action === "cancel") {
          if (this.pending.get(id)?.attempt === value && value) this.cancel(id);
          return;
        }
        if (action === "logout") {
          this.cancel(id);
          await this.file.delete(id, { signal });
          this.saved.delete(id);
          return;
        }
        if (!link) {
          if (action !== "key" || !value) throw new Error();
          await save({ access: value }, signal);
          return;
        }
        if (action === "start") {
          this.cancel(id);
          const next: Pending = {
            attempt: crypto.randomUUID(),
            stop: new AbortController(),
          };
          this.pending.set(id, next);
          const cancel = () => {
            if (this.pending.get(id) === next) this.cancel(id);
          };
          active.addEventListener("abort", cancel, {
            once: true,
            signal: next.stop.signal,
          });
          const start = anyAbortSignal([signal, next.stop.signal]);
          try {
            const { url, code, state } = await abortable(
              during(() => link.start(start)),
              start,
            );
            if (
              typeof url !== "string" ||
              !["http:", "https:"].includes(new URL(url).protocol) ||
              typeof state !== "string" ||
              (code !== undefined && (typeof code !== "string" || !code))
            )
              throw new Error();
            next.state = state;
            next.device = code !== undefined;
            return { url, user_code: code, attempt: next.attempt };
          } catch {
            cancel();
            throw new Error();
          }
        }
        const pending = this.pending.get(id);
        if (
          !pending ||
          pending.attempt !== attempt ||
          pending.state === undefined ||
          pending.busy ||
          !(
            (action === "poll" && pending.device) ||
            (action === "code" && !pending.device && value)
          )
        )
          throw new Error();
        const finish = anyAbortSignal([signal, pending.stop.signal]);
        pending.busy = true;
        try {
          const token = await abortable(
            during(() => link.finish(value, pending.state!, finish)),
            finish,
          );
          await save(token, finish);
          if (this.pending.get(id) === pending) this.cancel(id);
        } finally {
          pending.busy = false;
        }
        return;
      },
    };
  }
}
