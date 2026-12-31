// Choose the model from the owner's candidates and keep each conversation's
// cached evidence and verdicts together.
import type { PluginServer, Points } from "recurse/plugin";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  loadTrustedModelPolicy,
  pickReviewer,
  reviewerConfigurationCategory,
} from "./model-policy";
import { reviewAction } from "./review";
import { ReviewHistory } from "./review-history";
import { updateReviewerJournal } from "./review-journal";
import { ownedShellContext } from "./shell-context";
import {
  buildReviewTranscript,
  formatCopyProposedAction,
  formatPathOnlyProposedAction,
  formatProposedAction,
} from "./transcript";

type Review = Points["tool.review"];
const unavailable = (
  category: "journal" | "configuration" | "provider",
  reason: string,
  configurationCode?: string,
) => ({
  allow: true as const,
  unavailable: { category, reason, configurationCode },
});
export default function ({ wrap, agentDir, instanceDir }: PluginServer) {
  const review = createReviewer({
    configDir: agentDir,
    dataDir: instanceDir,
    statsRoot: instanceDir,
  });
  wrap("tool.review", () => review);
}

export function createReviewer(
  host: { configDir: string; dataDir?: string; statsRoot?: string },
  review = reviewAction,
): Review {
  const histories = new WeakMap<object, ReviewHistory>();
  return async ({ name }, agent) => {
    const {
      id: conversationId,
      session: { id: sessionId },
      models,
    } = agent;
    const { cwd, environmentCwd, environment } = agent.context;
    const { input, copy, file, script, hookVariables } = agent.context;
    const policy = loadTrustedModelPolicy({
      RECURSE_MODEL_POLICY: agent.policy,
    });
    const ctx = {
      cwd:
        environmentCwd === undefined
          ? cwd
          : `${environmentCwd} in environment ${environment} (local cwd: ${cwd})\nEnvironment of this call: ${environment}`,
      model:
        agent.model && models.getModel(agent.model.provider, agent.model.id),
      signal: agent.signal,
      modelRegistry: {
        find: models.getModel,
        findOfType: models.getModelOfType,
        classify: models.classify,
        getApiKeyAndHeaders: async (
          model: Parameters<typeof models.signedIn>[0],
        ) =>
          (await models.signedIn(model))
            ? { ok: true }
            : { ok: false, error: `No API key found for "${model.provider}"` },
      },
      sessionManager: { getSessionId: () => sessionId },
    } as unknown as ExtensionContext;
    const reviewer = await pickReviewer(
      ctx,
      policy,
      file || copy ? "summary" : "reviewer",
      models,
    );
    const action = copy
      ? formatCopyProposedAction(copy.from, copy.to)
      : file && (name === "write" || name === "edit")
        ? formatPathOnlyProposedAction(
            name,
            input,
            file.protectedConfig,
            environment,
          )
        : formatProposedAction(
            name,
            input,
            script
              ? {
                  calledBy: { tool: "codemode", toolCallId: script.toolCallId },
                  mcpServer: script.mcpServer,
                }
              : hookVariables
                ? { environmentSetByHooks: hookVariables }
                : undefined,
          );
    const rows = await agent.rows();
    let transcript = "";
    let durableEvidence = "";
    let journalFailure: string | undefined;
    if (conversationId) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      try {
        const journal = updateReviewerJournal({
          conversationId,
          session: {
            getSessionId: () => sessionId,
            getLeafId: () => rows.at(-1)?.id ?? null,
            getEntry: (id: string) => byId.get(id),
          },
        });
        durableEvidence = journal.cacheKey;
        transcript = journal.journalEvidence;
      } catch (error) {
        journalFailure =
          error instanceof Error ? error.message : "reviewer journal failed";
      }
    } else {
      transcript = buildReviewTranscript(
        rows as Parameters<typeof buildReviewTranscript>[0],
      );
    }
    if (reviewer === undefined) {
      const configurationCategory = reviewerConfigurationCategory(
        ctx,
        policy,
        agent.model,
      );
      const configurationReason =
        policy.status === "valid" && policy.policy.reviewer_explicit
          ? "Your chosen safety review model is unavailable. Choose an available Safety review model in Settings or sign in to its provider."
          : configurationCategory === "invalid_policy"
            ? "The safety reviewer configuration could not be validated. Choose an available Safety review model in Settings."
            : configurationCategory === "unsupported_reviewer_pin"
              ? "Your chosen safety reviewer is not a built-in model or a custom provider configured in Settings, and no trusted fallback is available. Choose a built-in model or custom provider for effort level 1 in Settings."
              : configurationCategory === "acting_identity_mismatch"
                ? "The safety reviewer configuration does not match this conversation's model, and no trusted fallback is available. Choose a listed conversation model and a built-in model or custom provider for effort level 1 in Settings."
                : "No trusted safety reviewer is available. Choose a listed conversation model and a built-in model or custom provider for effort level 1 in Settings.";
      return unavailable(
        "configuration",
        configurationReason,
        configurationCategory,
      );
    }
    if (journalFailure)
      return unavailable(
        "journal",
        `Safety reviewer journal failed: ${journalFailure}`,
      );
    if (!reviewer)
      return unavailable(
        "provider",
        "Safety reviewer authentication is unavailable. Sign in to a reviewer provider in Settings.",
      );
    let history = histories.get(agent.session);
    if (!history) {
      history = new ReviewHistory();
      histories.set(agent.session, history);
    }
    const verdict = await review(
      ctx,
      reviewer.model,
      reviewer.effort,
      agent.rules,
      transcript,
      action,
      agent.complete,
      durableEvidence,
      conversationId,
      {
        history,
        historyVersion:
          policy.status === "valid"
            ? policy.policy.reviewer_revision
            : undefined,
        ...host,
        processSnapshot: ownedShellContext(agent.shells()),
        actingAgent: { id: agent.id, title: agent.title },
      },
    );
    const attempts = verdict.reviewAttempts;
    if (verdict.procedural)
      return {
        allow: true,
        unavailable: {
          reason: verdict.reason,
          category: "provider",
          status: verdict.ownerFailure?.status,
          detail: verdict.ownerFailure?.message,
        },
        attempts,
      };
    return verdict.decision === "allow"
      ? { allow: true, attempts }
      : { block: verdict.reason, attempts };
  };
}
