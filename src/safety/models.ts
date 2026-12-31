// Model credentials stay here, never in the plugin context or the saved verdict.
import type { Models } from "@earendil-works/pi-ai";
import type { Points } from "../shared/extension_points";
import { hasAnthropicFederation } from "../auth";
import { oneLine, redactSecrets, truncateToolDetail } from "../tool_projection";

// Spec: Pi flattens HTTP status into a leading errorMessage prefix.
const HTTP_ERROR_PREFIX =
  /^(?:Error: )?(?:HTTP(?: status)?\s+([45]\d\d)\b\s*[: -]*|([45]\d\d)(?=\s|:|$)\s*[: -]*|[\w .-]+ API error \(([45]\d\d)\):\s*)/i;

type Agent = Parameters<Points["tool.review"]>[1];

export function reviewAccess(catalog: Models, ask: Models["completeSimple"]) {
  const credentials: (string | undefined)[] = [];
  let selected: { provider: string; id: string } | undefined;
  const models: Agent["models"] = {
    getModel: catalog.getModel.bind(catalog),
    getModelOfType: catalog.getModelOfType.bind(catalog),
    checkAuth: catalog.checkAuth.bind(catalog),
    classify: catalog.classify.bind(catalog),
    async signedIn(model) {
      selected = { provider: model.provider, id: model.id };
      const resolution = await catalog.getAuth(model);
      if (!resolution) return false;
      const { auth } = resolution;
      credentials.push(
        auth.apiKey,
        ...Object.values(auth.headers ?? {}).flatMap((value) =>
          value ? [value, /^(?:Bearer|Basic)\s+(\S+)/i.exec(value)?.[1]] : [],
        ),
        ...Object.entries(resolution.env ?? {}).flatMap(([name, value]) =>
          /key|token|secret|password/i.test(name) ? [value] : [],
        ),
      );
      return (
        model.type === "classifier" ||
        Boolean(auth.apiKey) ||
        (model.provider === "anthropic" &&
          hasAnthropicFederation(resolution.env))
      );
    },
  };
  const complete: Agent["complete"] = (
    model,
    request,
    { apiKey: _key, headers: _headers, env: _env, ...options } = {},
  ) => ask(model, request, options);
  const redact = (value: string) => redactSecrets(value, credentials);
  return {
    models,
    complete,
    redact,
    get selected() {
      return selected;
    },
    diagnostic(detail: string, status?: number) {
      const line = oneLine(redact(detail));
      const prefix = HTTP_ERROR_PREFIX.exec(line);
      if (prefix) status ??= Number(prefix[1] ?? prefix[2] ?? prefix[3]);
      const message = truncateToolDetail(
        line.slice(prefix?.[0].length ?? 0),
        200,
      );
      return { ...(status === undefined ? {} : { status }), message };
    },
  };
}
