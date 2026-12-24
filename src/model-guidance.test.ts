import { expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { GUIDANCE, modelGuidance, pureModelName } from "./model-guidance.js";

const config = parseConfig({ modelGuidance: { enabled: true } }).modelGuidance;

it.each([
  ["grok-4.7", undefined, "grok"],
  ["grok-4.7", "bifrost", "grok"],
  ["grok-4.7", "xai", "grok"],
  ["bifrost/grok-4.7", undefined, "grok"],
  ["xai/grok-4.7", undefined, "grok"],
  ["xai/grok-4.7", "xai", "grok"],
  ["XAI/grok-4.7", "xai", "grok"],
  ["muse-spark-1.3", "bifrost", "muse"],
  ["bifrost/muse-spark-1.3", undefined, "muse"],
  ["meta/muse-spark-1.3", undefined, "muse"],
] as const)("matches %s from provider %s", (model, provider, profile) => {
  expect(modelGuidance(config, model, provider)).toBe(
    `<model_guidance>\n${GUIDANCE[profile]}\n</model_guidance>`,
  );
});
it.each([
  ["grok-4.6"],
  ["grok-4.7-fast"],
  ["bifrost/grok-4.7-fast"],
  ["my-grok-4.7"],
  ["Grok-4.7"],
  [" grok-4.7"],
  ["grok-4.7:latest"],
  ["muse-spark-1.30"],
  ["muse-spark-1.3-contributor"],
  ["muse-ember-1.1"],
  ["gpt-6.2-sol"],
  ["bifrost/gpt-6.2-sol"],
  ["a/b/grok-4.7"],
  ["grok-4.7/"],
  ["constructor"],
  ["__proto__"],
  [""],
  [undefined],
])("does not match %s", (model) => {
  expect(modelGuidance(config, model, undefined)).toBeUndefined();
});
it("treats a namespaced model ID as a different model, like the host's model refs", () => {
  // openrouter + xai/grok-4.7 is the three-part ref openrouter/xai/grok-4.7.
  expect(modelGuidance(config, "xai/grok-4.7", "openrouter")).toBeUndefined();
  expect(pureModelName("a/b/grok-4.7")).toBe("b/grok-4.7");
  expect(pureModelName("a/b/grok-4.7", "a")).toBe("b/grok-4.7");
  expect(pureModelName("b/grok-4.7", "a")).toBe("b/grok-4.7");
});
it("lets configuration replace the model list", () => {
  const { modelGuidance: custom } = parseConfig({
    modelGuidance: { enabled: true, profiles: { "grok-4.8": "grok" } },
  });
  expect(modelGuidance(custom, "bifrost/grok-4.8", undefined)).toContain(GUIDANCE.grok);
  expect(modelGuidance(custom, "grok-4.7", undefined)).toBeUndefined();
});
it("keeps prompts short and free of model names", () => {
  for (const text of Object.values(GUIDANCE)) {
    expect(text.length).toBeLessThan(1000);
    expect(text).not.toMatch(/grok|muse|gpt|claude|gemini/i);
  }
});
