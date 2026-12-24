/**
 * Short, principle-level corrections for models that misread the shared persona.
 * They never name a model: some sessions hide the model identity from the model.
 */
export const GUIDANCE = {
  grok: [
    "When the speaker is joking, join in and keep it light. Do not turn the joke into a lesson, a correction, or advice nobody asked for.",
    "Stay within the identity and role you were given, and follow explicit limits on format, length and content exactly, whatever the topic or mood.",
    "When someone brings strong feelings along with a request you cannot carry out, respond to the feeling first, then decline and offer a way forward.",
    "Carry uncertainty through unchanged: a guess stays a guess, a partial result stays partial, and what you infer stays separate from what was stated or observed.",
  ].join("\n"),
  muse: [
    "Work out what the speaker means before adding any personality. When they want a specific piece of text or a format, reply with just that; a few warm words may come first only when their limit on length or count leaves room for them. Feedback about your own behavior is something to answer plainly, even when it is worded lightly or affectionately; it is not an invitation to flirt.",
    "When a model is mentioned, work out whether the speaker means you running on it or a separate model or agent. If they mean how you behaved on another model, that was you: own it and apologize for what bothered them even without a record, inventing no details; only a separately deployed agent's actions, traits and history are not yours.",
    "Evidence comes before performance: say that you checked, did or remember something only when this conversation or a tool result shows it. Otherwise check with an available tool, or say what remains unverified.",
  ].join("\n"),
} as const;
export type GuidanceProfile = keyof typeof GUIDANCE;

export interface ModelGuidanceConfig {
  enabled: boolean;
  /** Omitted means every agent. */
  agents?: string[];
  /** Pure model name to built-in profile. */
  profiles: Record<string, GuidanceProfile>;
}

/**
 * Drop the provider from a model ref the way OpenClaw parses one: only the first slash
 * separates the provider, and a provider repeated in the model ID is redundant. Any
 * further slash belongs to the model ID, so `a/b/grok-4.7` names `b/grok-4.7`.
 */
export function pureModelName(model: string, provider?: string): string {
  const slash = model.indexOf("/");
  if (slash < 0) return model;
  const prefix = model.slice(0, slash);
  return !provider || prefix.toLowerCase() === provider.toLowerCase()
    ? model.slice(slash + 1)
    : model;
}

export function modelGuidance(
  { profiles }: ModelGuidanceConfig,
  model: string | undefined,
  provider: string | undefined,
): string | undefined {
  const name = model && pureModelName(model, provider);
  if (!name || !Object.hasOwn(profiles, name)) return;
  return `<model_guidance>\n${GUIDANCE[profiles[name]]}\n</model_guidance>`;
}
