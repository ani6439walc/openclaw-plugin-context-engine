import { createHash } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";

export interface PrunedAnchorRecord {
  entryId: string;
  toolName: string;
  originalChars: number;
  prunedAtMs: number;
  replayFingerprint?: string;
}
export interface CompactionStateV1 {
  version: 1;
  sessionId: string;
  revision: number;
  boundaryEntryId: string;
  prunedToolResults: Record<string, PrunedAnchorRecord>;
  prunedToolCalls: Record<string, PrunedAnchorRecord>;
  updatedAtMs: number;
}
export const MAX_STATE_BYTES = 57_344;
export function stateKey(sessionId: string) {
  return /^[\w.:-]+$/u.test(sessionId) &&
    Buffer.byteLength(sessionId) <= 512 &&
    !/^[a-f0-9]{64}$/.test(sessionId)
    ? sessionId
    : createHash("sha256").update(sessionId).digest("hex");
}
export class CompactionStore {
  // A promise owns its cache slot. A late cold read cannot overwrite a newer commit.
  private readonly cache = new Map<string, Promise<CompactionStateV1 | undefined>>();
  constructor(private readonly runtime: OpenClawPluginApi["runtime"]) {}
  private open() {
    return this.runtime.state.openKeyedStoreV2<CompactionStateV1>({
      namespace: "compaction-state",
      retention: "bounded",
      maxEntries: 1024,
      overflowPolicy: "evict-oldest",
    });
  }
  private remember(id: string, value: Promise<CompactionStateV1 | undefined>) {
    this.cache.delete(id);
    this.cache.set(id, value);
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }
  get(id: string) {
    const cached = this.cache.get(id);
    if (cached) return this.remember(id, cached);
    const pending = this.open()
      .lookup(stateKey(id))
      .then((state) => {
        if (state && (state.version !== 1 || state.sessionId !== id))
          throw new Error("Invalid compaction state");
        return state;
      })
      .catch((error) => {
        if (this.cache.get(id) === pending) this.cache.delete(id);
        throw error;
      });
    return this.remember(id, pending);
  }
  async save(state: CompactionStateV1, signal?: AbortSignal, assertCurrent?: () => void) {
    // The host accepts ordinary JSON objects only, including for ID-indexed records.
    const value = {
      ...state,
      prunedToolCalls: { ...state.prunedToolCalls },
      prunedToolResults: { ...state.prunedToolResults },
    };
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_STATE_BYTES) return false;
    signal?.throwIfAborted();
    assertCurrent?.();
    await this.open().register(stateKey(state.sessionId), value, {
      assertCurrent: () => {
        signal?.throwIfAborted();
        assertCurrent?.();
      },
    });
    this.remember(state.sessionId, Promise.resolve(value));
    return true;
  }
  async delete(id: string) {
    await this.open().delete(stateKey(id));
    this.evict(id);
  }
  evict(id: string) {
    this.cache.delete(id);
  }
  clear() {
    this.cache.clear();
  }
}
