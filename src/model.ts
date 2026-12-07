import { getModel } from "@earendil-works/pi-ai/compat";
import type { ModelClient } from "@superdurable/dex-agents/builtin-loop";
import { createPiAiModelClient } from "@superdurable/dex-agents-pi";

import type { SettingLookup } from "./settings.ts";

/**
 * The quick-scan model (design R9): an Anthropic model through pi-ai, keyed by
 * the application secret ANTHROPIC_API_KEY. ROADMAP_MODEL optionally names
 * another model of pi-ai's Anthropic catalog.
 */
export const DEFAULT_MODEL_ID = "claude-opus-5-5";
export const REASONING_EFFORT = "high";

export const MISSING_MODEL_MESSAGE = "No model is configured: set the secret ANTHROPIC_API_KEY in the Project's Configuration";

/** The pi-ai client of the configured model, or the client that explains what to configure. */
export function configuredModelClient(lookup: SettingLookup): ModelClient {
  const apiKey = lookup("ANTHROPIC_API_KEY");
  if (!apiKey) {
    return unconfiguredModel;
  }
  const modelId = lookup("ROADMAP_MODEL") || DEFAULT_MODEL_ID;
  return createPiAiModelClient(getModel("anthropic", modelId as never), { apiKey });
}

/** The model of a process without a configured model: every call fails with what to configure. */
export const unconfiguredModel: ModelClient = {
  async callModel() {
    throw new Error(MISSING_MODEL_MESSAGE);
  },
  estimateInputTokens: () => 0,
};
