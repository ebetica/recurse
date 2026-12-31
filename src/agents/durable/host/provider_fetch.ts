// Read the current sign-in on each request. A rejected connection only needs
// another attempt when the account changed; never return its credential.
import type { ProviderFetch } from "../../../plugin";

export function providerFetch(
  token: (provider: string) => Promise<string | undefined>,
): ProviderFetch {
  return (provider) => {
    let used: string | undefined;
    return {
      prepare: async () => {
        used = await token(provider);
        return undefined;
      },
      send: (url, init) => {
        const headers = new Headers(init?.headers);
        if (used) headers.set("authorization", `Bearer ${used}`);
        return fetch(url, { ...init, headers, redirect: "error" });
      },
      changed: async () => {
        const current = await token(provider);
        return current !== undefined && current !== used;
      },
    };
  };
}
