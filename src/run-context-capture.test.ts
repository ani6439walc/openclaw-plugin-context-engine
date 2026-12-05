import { afterEach, expect, it, vi } from "vitest";
import { RunContextCapture } from "./run-context-capture.js";
afterEach(() => {
  vi.useRealTimers();
});
it("prefers a session ID, scopes ID-less fallback to a session key, and observes TTL", () => {
  vi.useFakeTimers();
  const c = new RunContextCapture();
  c.capture({ sessionKey: "same", runId: "key" });
  expect(c.lookup({ sessionId: "1", sessionKey: "same" })?.runId).toBe("key");
  c.capture({ sessionKey: "same", sessionId: "2", runId: "id" });
  expect(c.lookup({ sessionId: "1", sessionKey: "same" })).toBeUndefined();
  expect(c.lookup({ sessionId: "2" })?.runId).toBe("id");
  vi.advanceTimersByTime(300000);
  expect(c.lookup({ sessionId: "2" })).toBeUndefined();
});
it("keeps the 256 newest captures and never copies private context fields", () => {
  const c = new RunContextCapture();
  for (let i = 0; i < 257; i++) c.capture({ sessionId: String(i) });
  expect(c.lookup({ sessionId: "0" })).toBeUndefined();
  expect(c.lookup({ sessionId: "1" })).toBeDefined();
  const ctx = { sessionId: "1", trace: "private", inputProvenance: "private" };
  c.capture(ctx);
  expect(c.lookup(ctx)).not.toHaveProperty("trace");
  expect(c.lookup(ctx)).not.toHaveProperty("inputProvenance");
  c.clear();
  expect(c.lookup(ctx)).toBeUndefined();
});
