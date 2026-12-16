import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authStore } from "@/api/auth-store";

import {
  __resetQueryPersistenceIdbForTests,
  clearPersistedQueryCache,
  flushPersistedQueryCacheNow,
  hydratePersistedQueryCache,
  IDB_DATABASE_NAME,
  releaseInMemorySerializedQueryCache,
  startPersistedQueryCache,
  waitForPersistedQueryCacheHydration,
  waitForPersistedQueryCacheIdle,
} from "./query-persistence";

describe("query persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    authStore.setSession({
      accessToken: "cache-token",
      userId: "user-cache",
      workspaceId: "workspace-cache",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    authStore.clear();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("hydrates successful workspace data after a refresh", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "messages", "s1"], [
      { id: "m1", content: "完整的长文本" },
    ]);
    vi.advanceTimersByTime(1_300);
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "messages", "s1"]),
    ).toEqual([{ id: "m1", content: "完整的长文本" }]);
  });

  it("does not persist credential-shaped query keys", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "provider-settings"], {
      secret: "must-not-be-cached",
    });
    vi.advanceTimersByTime(1_300);
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "provider-settings"]),
    ).toBeUndefined();
  });

  it("keeps paper search drafts and response snapshots out of browser storage", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    source.setQueryData(key, { query: "private research draft", cards: {}, response: { results: [] } });
    source.setQueryData(["workspace", "workspace-cache", "files"], []);
    vi.advanceTimersByTime(1_300);
    stop();
    expect(Object.values(localStorage).join(" ")).not.toContain("private research draft");
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(key)).toBeUndefined();
    expect(restored.getQueryData(["workspace", "workspace-cache", "files"])).toEqual([]);
  });

  it("does not schedule browser-storage writes for private paper search typing", () => {
    const source = new QueryClient();
    const write = vi.spyOn(Storage.prototype, "setItem");
    const stop = startPersistedQueryCache(source);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    source.setQueryData(key, { query: "first draft" });
    vi.advanceTimersByTime(1_300);
    source.setQueryData(key, { query: "revised draft" });
    vi.advanceTimersByTime(1_300);
    stop();
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects an injected old paper-search snapshot during hydration", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "files"], []);
    vi.advanceTimersByTime(1_300);
    stop();
    const storageKey = Object.keys(localStorage).find(key => key.startsWith("learngraph:query-cache:v1:"))!;
    const saved = JSON.parse(localStorage.getItem(storageKey)!);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    saved.state.queries.push({ ...saved.state.queries[0], queryKey: key, queryHash: JSON.stringify(key), state: { ...saved.state.queries[0].state, data: { query: "must not return" } } });
    localStorage.setItem(storageKey, JSON.stringify(saved));
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(key)).toBeUndefined();
    expect(restored.getQueryData(["workspace", "workspace-cache", "files"])).toEqual([]);
  });

  it("persists durable history without reviving live stream overlays", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const liveKey = ["workspace", "workspace-cache", "live-chat-messages"];
    const durableKey = ["workspace", "workspace-cache", "messages", "s1"];
    source.setQueryData(liveKey, [{ id: "temp-assistant", content: "partial" }]);
    source.setQueryData(durableKey, [{ id: "m1", content: "saved" }]);
    vi.advanceTimersByTime(1_300);
    stop();
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(liveKey)).toBeUndefined();
    expect(restored.getQueryData(durableKey)).toEqual([{ id: "m1", content: "saved" }]);
  });

  it("clears the workspace snapshot without touching unrelated localStorage", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "messages", "s1"], [1]);
    vi.advanceTimersByTime(1_300);
    stop();
    localStorage.setItem("learngraph:test-setting", "keep");

    clearPersistedQueryCache({ workspaceId: "workspace-cache" });
    expect(localStorage.getItem("learngraph:test-setting")).toBe("keep");

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "messages", "s1"]),
    ).toBeUndefined();
  });

  it("flushes the persisted cache synchronously before the debounce timer fires", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const write = vi.spyOn(Storage.prototype, "setItem");

    source.setQueryData(["workspace", "workspace-cache", "messages", "s-now"], [
      { id: "m-now", content: "immediate flush" },
    ]);
    // Debounce has not elapsed yet
    expect(write).not.toHaveBeenCalled();

    flushPersistedQueryCacheNow(source);
    expect(write).toHaveBeenCalledTimes(1);

    // Advancing past the original debounce window should not double-write.
    vi.advanceTimersByTime(2_000);
    expect(write).toHaveBeenCalledTimes(1);
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "messages", "s-now"]),
    ).toEqual([{ id: "m-now", content: "immediate flush" }]);
  });

  it("skips scheduling writes when a 304 refetch returns the same data reference", async () => {
    const source = new QueryClient();
    const write = vi.spyOn(Storage.prototype, "setItem");
    const stop = startPersistedQueryCache(source);
    const key = ["workspace", "workspace-cache", "messages", "s-304"];
    const payload = [{ id: "m1", content: "stable payload" }];

    source.setQueryData(key, payload);
    vi.advanceTimersByTime(1_300);
    expect(write).toHaveBeenCalledTimes(1);

    // Simulate a 304 conditional refetch returning the exact same reference.
    await source.fetchQuery({
      queryKey: key,
      queryFn: async () => payload,
      staleTime: 0,
    });
    vi.advanceTimersByTime(2_500);
    expect(write).toHaveBeenCalledTimes(1);

    // A genuinely new reference triggers persistence again.
    source.setQueryData(key, [...payload, { id: "m2", content: "new message" }]);
    vi.advanceTimersByTime(1_300);
    expect(write).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not schedule writes for live-chat-messages overlays or unrelated removals", () => {
    const source = new QueryClient();
    const write = vi.spyOn(Storage.prototype, "setItem");
    const stop = startPersistedQueryCache(source);
    const liveKey = ["workspace", "workspace-cache", "live-chat-messages"];

    source.setQueryData(liveKey, [{ id: "temp-1", content: "streaming..." }]);
    vi.advanceTimersByTime(2_000);
    expect(write).not.toHaveBeenCalled();

    source.removeQueries({ queryKey: liveKey });
    vi.advanceTimersByTime(2_000);
    expect(write).not.toHaveBeenCalled();
    stop();
  });

  it("serializes each query once and reuses cached JSON for unchanged queries", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const bigKey = ["workspace", "workspace-cache", "messages", "s-big"];
    const metaKey = ["workspace", "workspace-cache", "sessions"];

    source.setQueryData(bigKey, [{ id: "m1", content: "huge katex body" }]);
    stringifySpy.mockClear();
    vi.advanceTimersByTime(1_300);
    const firstWriteStringifyCalls = stringifySpy.mock.calls.filter(
      ([arg]) =>
        typeof arg === "object" &&
        arg !== null &&
        "queryHash" in arg &&
        (arg as { queryHash: string }).queryHash === JSON.stringify(bigKey),
    );
    expect(firstWriteStringifyCalls).toHaveLength(1);

    // Updating a second query must NOT re-stringify the unchanged first query.
    source.setQueryData(metaKey, [{ id: "s-big", title: "updated" }]);
    stringifySpy.mockClear();
    vi.advanceTimersByTime(1_300);
    const secondWriteBigStringifyCalls = stringifySpy.mock.calls.filter(
      ([arg]) =>
        typeof arg === "object" &&
        arg !== null &&
        "queryHash" in arg &&
        (arg as { queryHash: string }).queryHash === JSON.stringify(bigKey),
    );
    expect(secondWriteBigStringifyCalls).toHaveLength(0);

    // Releasing the in-memory JSON mirror keeps localStorage intact and forces
    // re-serialization on demand on the next write.
    expect(releaseInMemorySerializedQueryCache(source)).toBeGreaterThan(0);
    expect(releaseInMemorySerializedQueryCache(source)).toBe(0);

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(bigKey)).toEqual([{ id: "m1", content: "huge katex body" }]);

    source.setQueryData(metaKey, [{ id: "s-big", title: "updated-again" }]);
    stringifySpy.mockClear();
    vi.advanceTimersByTime(1_300);
    const thirdWriteBigStringifyCalls = stringifySpy.mock.calls.filter(
      ([arg]) =>
        typeof arg === "object" &&
        arg !== null &&
        "queryHash" in arg &&
        (arg as { queryHash: string }).queryHash === JSON.stringify(bigKey),
    );
    expect(thirdWriteBigStringifyCalls).toHaveLength(1);
    stop();
  });

  it("uses requestIdleCallback with 2000ms timeout when available and cancels it on flush", () => {
    const idleCallbacks = new Map<number, IdleRequestCallback>();
    let nextId = 1;
    const requestIdle = vi.fn(
      (cb: IdleRequestCallback, _options?: IdleRequestOptions) => {
        const id = nextId++;
        idleCallbacks.set(id, cb);
        return id;
      },
    );
    const cancelIdle = vi.fn((id: number) => {
      idleCallbacks.delete(id);
    });
    const origRequestIdle = window.requestIdleCallback;
    const origCancelIdle = window.cancelIdleCallback;
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: requestIdle,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: cancelIdle,
    });

    try {
      const source = new QueryClient();
      const write = vi.spyOn(Storage.prototype, "setItem");
      const stop = startPersistedQueryCache(source);
      source.setQueryData(["workspace", "workspace-cache", "messages", "s-idle"], [
        { id: "m-idle" },
      ]);
      vi.advanceTimersByTime(700);
      expect(requestIdle).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 2_000,
      });
      expect(write).not.toHaveBeenCalled();

      // Flushing cancels the pending idle callback and writes synchronously.
      flushPersistedQueryCacheNow(source);
      expect(cancelIdle).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      Object.defineProperty(window, "requestIdleCallback", {
        configurable: true,
        writable: true,
        value: origRequestIdle,
      });
      Object.defineProperty(window, "cancelIdleCallback", {
        configurable: true,
        writable: true,
        value: origCancelIdle,
      });
    }
  });
});

function createMockIndexedDb(options?: { failOpen?: boolean; throwOnOpen?: boolean }) {
  const stores = new Map<string, Map<string, unknown>>();

  const makeDatabase = (): IDBDatabase => {
    const db = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return {} as IDBObjectStore;
      },
      transaction: (storeName: string) => {
        const map = stores.get(storeName) ?? new Map<string, unknown>();
        stores.set(storeName, map);
        const tx = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          objectStore: () => ({
            get: (key: string) => {
              const req = {
                result: undefined as unknown,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                req.result = map.get(key);
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req;
            },
            put: (record: { scope: string }) => {
              const req = {
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                map.set(record.scope, record);
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req;
            },
            delete: (key: string) => {
              const req = {
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                map.delete(key);
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req;
            },
            clear: () => {
              const req = {
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                map.clear();
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req;
            },
            getAllKeys: () => {
              const req = {
                result: [] as string[],
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                req.result = Array.from(map.keys());
                req.onsuccess?.();
                queueMicrotask(() => tx.oncomplete?.());
              });
              return req;
            },
          }),
        };
        return tx;
      },
      close: () => undefined,
      onversionchange: null as (() => void) | null,
    };
    return db as unknown as IDBDatabase;
  };

  const open = vi.fn((name: string) => {
    expect(name).toBe(IDB_DATABASE_NAME);
    if (options?.throwOnOpen) {
      throw new Error("SecurityError: IndexedDB blocked in private mode");
    }
    const req = {
      result: undefined as unknown as IDBDatabase,
      onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onblocked: null as (() => void) | null,
    };
    queueMicrotask(() => {
      if (options?.failOpen) {
        req.onerror?.();
        return;
      }
      const db = makeDatabase();
      req.result = db;
      if (!stores.has("snapshots")) {
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req as unknown as IDBOpenDBRequest;
  });

  return {
    factory: { open } as unknown as IDBFactory,
    stores,
    open,
  };
}

describe("query persistence IndexedDB tier", () => {
  const originalIndexedDb = globalThis.indexedDB;

  beforeEach(() => {
    __resetQueryPersistenceIdbForTests();
    localStorage.clear();
    sessionStorage.clear();
    authStore.setSession({
      accessToken: "idb-token",
      userId: "user-idb",
      workspaceId: "workspace-idb",
    });
  });

  afterEach(() => {
    __resetQueryPersistenceIdbForTests();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: originalIndexedDb,
    });
    authStore.clear();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("persists >1.5M conversations in IndexedDB while keeping compact shell metadata in localStorage", async () => {
    const mockIdb = createMockIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: mockIdb.factory,
    });

    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const sessionsKey = ["workspace", "workspace-idb", "sessions"];
    const hugeChatKey = ["workspace", "workspace-idb", "messages", "s-11-turns"];
    const hugeBody = "x".repeat(2_100_000); // > 1.5M old localStorage ceiling

    source.setQueryData(sessionsKey, [{ id: "s-11-turns", title: "11 轮长对话" }]);
    source.setQueryData(hugeChatKey, [{ id: "m-long", content: hugeBody }]);

    flushPersistedQueryCacheNow(source);
    // Releasing in-memory mirror right after flush must not corrupt the queued IDB write.
    expect(releaseInMemorySerializedQueryCache(source)).toBeGreaterThan(0);
    await waitForPersistedQueryCacheIdle();
    stop();

    // Compact localStorage shell holds small metadata only (stays well below 350 KB).
    const shellRaw = localStorage.getItem("learngraph:query-cache:v1:user-idb:workspace-idb")!;
    expect(shellRaw).toBeTruthy();
    expect(shellRaw.length).toBeLessThan(350_000);
    expect(shellRaw).not.toContain("m-long");

    // Cold start restores shell synchronously, then hydrates the 2.1M chat asynchronously from IndexedDB.
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(sessionsKey)).toEqual([{ id: "s-11-turns", title: "11 轮长对话" }]);
    expect(restored.getQueryData(hugeChatKey)).toBeUndefined();

    const hydratedCount = await waitForPersistedQueryCacheHydration(restored);
    expect(hydratedCount).toBeGreaterThanOrEqual(1);
    expect(restored.getQueryData(hugeChatKey)).toEqual([{ id: "m-long", content: hugeBody }]);
  });

  it("does not overwrite fresher live data when IndexedDB hydration completes later", async () => {
    const mockIdb = createMockIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: mockIdb.factory,
    });

    const key = ["workspace", "workspace-idb", "messages", "s-race"];
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(key, [{ id: "m-old", content: "y".repeat(200_000) }], {
      updatedAt: Date.now() - 10_000,
    });
    flushPersistedQueryCacheNow(source);
    await waitForPersistedQueryCacheIdle();
    stop();

    const restored = new QueryClient();
    // Simulate a live network response arriving before async IDB hydration finishes.
    restored.setQueryData(key, [{ id: "m-fresh", content: "live network reply" }], {
      updatedAt: Date.now() + 10_000,
    });
    hydratePersistedQueryCache(restored);
    await waitForPersistedQueryCacheHydration(restored);

    expect(restored.getQueryData(key)).toEqual([
      { id: "m-fresh", content: "live network reply" },
    ]);
  });

  it("clears both localStorage and IndexedDB snapshots on clearPersistedQueryCache", async () => {
    const mockIdb = createMockIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: mockIdb.factory,
    });

    const key = ["workspace", "workspace-idb", "messages", "s-clear"];
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(key, [{ id: "m1", content: "z".repeat(200_000) }]);
    flushPersistedQueryCacheNow(source);
    await waitForPersistedQueryCacheIdle();
    stop();

    clearPersistedQueryCache({ workspaceId: "workspace-idb" });
    await waitForPersistedQueryCacheIdle();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    await waitForPersistedQueryCacheHydration(restored);
    expect(restored.getQueryData(key)).toBeUndefined();
  });

  it("degrades gracefully to localStorage when IndexedDB throws in restricted/private mode", async () => {
    const mockIdb = createMockIndexedDb({ throwOnOpen: true });
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: mockIdb.factory,
    });

    const key = ["workspace", "workspace-idb", "messages", "s-private"];
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(key, [{ id: "m-priv", content: "ok" }]);
    flushPersistedQueryCacheNow(source);
    await waitForPersistedQueryCacheIdle();
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    await waitForPersistedQueryCacheHydration(restored);
    expect(restored.getQueryData(key)).toEqual([{ id: "m-priv", content: "ok" }]);
  });
});
