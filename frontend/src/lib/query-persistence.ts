import {
  dehydrate,
  hydrate,
  type DehydratedState,
  type QueryClient,
} from "@tanstack/react-query";

import { authStore } from "@/api/auth-store";

/**
 * Small, deliberately bounded persistence layer for the React Query cache.
 *
 * The cache is namespaced by account and workspace, so a refresh can paint the
 * last known page immediately without ever showing another tenant's data.
 * Network requests still refresh stale entries in the background.
 */
const STORAGE_PREFIX = "learngraph:query-cache:v1:";
const CACHE_VERSION = 1;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
// Keep enough room for other application settings in browsers with a 5 MB
// localStorage quota. Query data is already JSON, so characters are a useful
// conservative proxy for bytes here.
const MAX_CACHE_CHARS = 2_000_000;
const MAX_QUERY_CHARS = 1_500_000;
const WRITE_DELAY_MS = 650;
const IDLE_TIMEOUT_MS = 2_000;
const FALLBACK_WRITE_DELAY_MS = 1_200;
const SENSITIVE_KEY_PARTS =
  /(?:settings?|provider|token|secret|password|credential|authorization|api[-_]?key|private[-_]?key)/iu;

type PersistedEnvelope = {
  version: number;
  savedAt: number;
  state: DehydratedState;
};

type CacheScope = {
  identity: string;
  storageScope: string;
  workspaceId: string;
};

function getStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function stableHash(value: string): string {
  // FNV-1a is only used to make a stable namespace when an older server does
  // not return userId. It is not used as a security primitive.
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function encodeScopePart(value: string): string {
  return encodeURIComponent(value);
}

function activeScope(): CacheScope | null {
  const session = authStore.getSession();
  if (!session?.workspaceId) return null;
  const identity =
    session.userId?.trim() ||
    session.username?.trim() ||
    stableHash(session.accessToken);
  return {
    identity,
    storageScope: `${encodeScopePart(identity)}:${encodeScopePart(session.workspaceId)}`,
    workspaceId: session.workspaceId,
  };
}

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`;
}

function isPersistableQueryKey(
  queryKey: readonly unknown[],
  scope: CacheScope,
): boolean {
  const namespace = queryKey[0];
  // Live stream overlays and paper-search UI belong only to this runtime.
  // Durable history has its own cache; temporary drafts must not reach disk.
  if (queryKey[2] === "live-chat-messages" || queryKey[2] === "paper-search-ui") {
    return false;
  }
  if (namespace !== "workspace" && namespace !== "identity") return false;
  if (namespace === "workspace" && queryKey[1] !== scope.workspaceId) {
    return false;
  }
  if (
    namespace === "identity" &&
    queryKey[1] !== scope.identity &&
    queryKey[1] !== "anonymous"
  ) {
    return false;
  }
  // Query keys are intentionally cheap to inspect here. Avoid putting a
  // future credential-bearing endpoint into localStorage just because it was
  // added under the normal workspace namespace.
  return !queryKey.some(
    (part) => typeof part === "string" && SENSITIVE_KEY_PARTS.test(part),
  );
}

function isPersistableQuery(
  query: {
    queryKey: readonly unknown[];
    state: { status: string; data: unknown };
  },
  scope: CacheScope,
): boolean {
  if (query.state.status !== "success" || query.state.data === undefined) {
    return false;
  }
  return isPersistableQueryKey(query.queryKey, scope);
}

type SerializedQueryCacheEntry = {
  dataUpdatedAt: number;
  data: unknown;
  status: string;
  fetchStatus: string;
  json: string | null;
};

type PersistedSnapshotTracker = {
  generation: number;
  storageScope: string;
  dataByHash: Map<string, unknown>;
};

let clearGeneration = 0;
const serializedQueriesByClient = new WeakMap<
  QueryClient,
  Map<string, SerializedQueryCacheEntry>
>();
const persistedSnapshotsByClient = new WeakMap<
  QueryClient,
  PersistedSnapshotTracker
>();

function getPersistedDataMap(
  queryClient: QueryClient,
  scope: CacheScope,
): Map<string, unknown> | null {
  const tracker = persistedSnapshotsByClient.get(queryClient);
  if (
    !tracker ||
    tracker.generation !== clearGeneration ||
    tracker.storageScope !== scope.storageScope
  ) {
    return null;
  }
  return tracker.dataByHash;
}

const pausedPersistenceClients = new WeakSet<QueryClient>();

/**
 * Pause or resume writing `queryClient` snapshots to storage.
 * Used when background RAM trimming evicts unobserved queries so a subsequent
 * `pagehide`/`beforeunload` flush does not overwrite the full snapshot on disk.
 */
export function setPersistedQueryCachePaused(
  queryClient: QueryClient,
  paused: boolean,
): void {
  if (paused) {
    pausedPersistenceClients.add(queryClient);
  } else {
    pausedPersistenceClients.delete(queryClient);
  }
}

export function isPersistedQueryCachePaused(queryClient: QueryClient): boolean {
  return pausedPersistenceClients.has(queryClient);
}

/**
 * Releases the in-memory JSON string mirror (`serializedQueriesByClient`) for
 * `queryClient` to reclaim up to ~2M chars of JS heap while backgrounded.
 * Persisted data already written to `localStorage` is untouched; subsequent
 * writes re-serialize on demand.
 */
export function releaseInMemorySerializedQueryCache(
  queryClient?: QueryClient,
): number {
  const target = queryClient ?? lastStartedQueryClient;
  if (!target) return 0;
  const cached = serializedQueriesByClient.get(target);
  if (!cached) return 0;
  const released = cached.size;
  cached.clear();
  serializedQueriesByClient.delete(target);
  return released;
}

function persistQueryCache(queryClient: QueryClient): void {
  if (pausedPersistenceClients.has(queryClient)) return;
  const scope = activeScope();
  const storage = getStorage();
  if (!scope || !storage) return;

  try {
    const dehydrated = dehydrate(queryClient, {
      shouldDehydrateQuery: (query) => isPersistableQuery(query, scope),
    });
    const queries = [...dehydrated.queries].sort(
      (left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt,
    );
    const previousSerialized = serializedQueriesByClient.get(queryClient);
    const nextSerialized = new Map<string, SerializedQueryCacheEntry>();
    const keptDataByHash = new Map<string, unknown>();
    const keptJson: string[] = [];

    const prefix = `{"version":${CACHE_VERSION},"savedAt":${Date.now()},"state":{"mutations":[],"queries":[`;
    const suffix = `]}}`;
    let totalChars = prefix.length + suffix.length;

    for (const query of queries) {
      const cached = previousSerialized?.get(query.queryHash);
      let json: string | null;
      if (
        cached &&
        cached.dataUpdatedAt === query.state.dataUpdatedAt &&
        Object.is(cached.data, query.state.data) &&
        cached.status === query.state.status &&
        cached.fetchStatus === query.state.fetchStatus
      ) {
        json = cached.json;
      } else {
        try {
          const encoded = JSON.stringify(query);
          json = encoded.length <= MAX_QUERY_CHARS ? encoded : null;
        } catch {
          json = null;
        }
      }
      nextSerialized.set(query.queryHash, {
        dataUpdatedAt: query.state.dataUpdatedAt,
        data: query.state.data,
        status: query.state.status,
        fetchStatus: query.state.fetchStatus,
        json,
      });
      if (json === null) continue;
      const addedChars = keptJson.length > 0 ? json.length + 1 : json.length;
      if (totalChars + addedChars > MAX_CACHE_CHARS) continue;
      keptJson.push(json);
      keptDataByHash.set(query.queryHash, query.state.data);
      totalChars += addedChars;
    }

    serializedQueriesByClient.set(queryClient, nextSerialized);
    const serialized = `${prefix}${keptJson.join(",")}${suffix}`;
    if (serialized.length > MAX_CACHE_CHARS) return;
    storage.setItem(storageKey(scope.storageScope), serialized);
    persistedSnapshotsByClient.set(queryClient, {
      generation: clearGeneration,
      storageScope: scope.storageScope,
      dataByHash: keptDataByHash,
    });
  } catch {
    // Quota errors, circular application data, and private browsing policies
    // must never make the live query client unusable.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readEnvelope(
  raw: string,
  scope: CacheScope,
): PersistedEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (parsed.version !== CACHE_VERSION || typeof parsed.savedAt !== "number") {
      return null;
    }
    if (Date.now() - parsed.savedAt > MAX_CACHE_AGE_MS) return null;

    const state = parsed.state;
    if (!isRecord(state) || !Array.isArray(state.queries)) return null;
    const queries = state.queries.filter(
      (query): query is DehydratedState["queries"][number] => {
        if (
          !isRecord(query) ||
          !Array.isArray(query.queryKey) ||
          !isRecord(query.state)
        ) {
          return false;
        }
        const namespace = query.queryKey[0];
        if (query.queryKey[2] === "live-chat-messages" || query.queryKey[2] === "paper-search-ui") return false;
        if (
          query.queryKey.some(
            (part) =>
              typeof part === "string" && SENSITIVE_KEY_PARTS.test(part),
          )
        ) {
          return false;
        }
        return (
          ((namespace === "workspace" &&
            query.queryKey[1] === scope.workspaceId) ||
            (namespace === "identity" &&
              (query.queryKey[1] === scope.identity ||
                query.queryKey[1] === "anonymous"))) &&
          query.state.status === "success"
        );
      },
    );
    return {
      version: CACHE_VERSION,
      savedAt: parsed.savedAt,
      state: { mutations: [], queries },
    };
  } catch {
    return null;
  }
}

/** Hydrate the active account/workspace cache before React starts rendering. */
export function hydratePersistedQueryCache(queryClient: QueryClient): void {
  const scope = activeScope();
  const storage = getStorage();
  if (!scope || !storage) return;

  const key = storageKey(scope.storageScope);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return;
  }
  if (!raw) return;

  const envelope = readEnvelope(raw, scope);
  if (!envelope) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore unavailable storage.
    }
    return;
  }
  try {
    hydrate(queryClient, envelope.state);
    const hydratedDataByHash = new Map<string, unknown>();
    const cache = queryClient.getQueryCache();
    for (const query of envelope.state.queries) {
      const liveQuery = cache.get(query.queryHash);
      if (liveQuery && liveQuery.state.status === "success") {
        hydratedDataByHash.set(query.queryHash, liveQuery.state.data);
      }
    }
    persistedSnapshotsByClient.set(queryClient, {
      generation: clearGeneration,
      storageScope: scope.storageScope,
      dataByHash: hydratedDataByHash,
    });
  } catch {
    // A stale schema or malformed cached value should fall back to the API.
    try {
      storage.removeItem(key);
    } catch {
      // Ignore unavailable storage.
    }
  }
}

const activeFlushers = new WeakMap<QueryClient, () => void>();
let lastStartedQueryClient: QueryClient | null = null;

/**
 * Synchronously flush the persisted React Query cache to storage right now,
 * cancelling any pending debounced write timer. Useful on mobile/PWA background
 * transitions (`visibilitychange === 'hidden'` / `pagehide`) before iOS Jetsam
 * can suspend or evict the WebView.
 */
export function flushPersistedQueryCacheNow(queryClient?: QueryClient): void {
  const target = queryClient ?? lastStartedQueryClient;
  if (!target) return;
  const flusher = activeFlushers.get(target);
  if (flusher) {
    flusher();
    return;
  }
  persistQueryCache(target);
}

/**
 * Subscribe once to cache changes and write a debounced snapshot. The caller
 * owns the returned cleanup function (the app normally lives for the whole
 * browser tab).
 */
export function startPersistedQueryCache(queryClient: QueryClient): () => void {
  if (typeof window === "undefined") return () => undefined;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: number | null = null;
  let stopped = false;
  const scheduledDataByHash = new Map<string, unknown>();

  const cancelScheduled = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (
      idleHandle !== null &&
      typeof window.cancelIdleCallback === "function"
    ) {
      window.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  };

  const runPersist = () => {
    scheduledDataByHash.clear();
    if (!stopped && !pausedPersistenceClients.has(queryClient)) {
      persistQueryCache(queryClient);
    }
  };

  const flush = () => {
    cancelScheduled();
    runPersist();
  };

  const schedule = () => {
    if (stopped || pausedPersistenceClients.has(queryClient)) return;
    cancelScheduled();
    if (typeof window.requestIdleCallback === "function") {
      timer = setTimeout(() => {
        timer = null;
        if (stopped || pausedPersistenceClients.has(queryClient)) return;
        idleHandle = window.requestIdleCallback(
          () => {
            idleHandle = null;
            runPersist();
          },
          { timeout: IDLE_TIMEOUT_MS },
        );
      }, WRITE_DELAY_MS);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      runPersist();
    }, FALLBACK_WRITE_DELAY_MS);
  };

  activeFlushers.set(queryClient, flush);
  lastStartedQueryClient = queryClient;

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (stopped || pausedPersistenceClients.has(queryClient)) return;
    const scope = activeScope();
    if (!scope) return;

    if (event.type === "removed") {
      if (!isPersistableQueryKey(event.query.queryKey, scope)) return;
      const persisted = getPersistedDataMap(queryClient, scope);
      const hadPending = scheduledDataByHash.delete(event.query.queryHash);
      if (persisted && !persisted.has(event.query.queryHash) && !hadPending) {
        return;
      }
      schedule();
      return;
    }

    if (event.type !== "updated" || event.action?.type !== "success") return;
    if (!isPersistableQuery(event.query, scope)) return;

    const hash = event.query.queryHash;
    const nextData = event.query.state.data;
    const persisted = getPersistedDataMap(queryClient, scope);
    if (
      persisted &&
      persisted.has(hash) &&
      Object.is(persisted.get(hash), nextData)
    ) {
      return;
    }
    if (
      (timer !== null || idleHandle !== null) &&
      scheduledDataByHash.has(hash) &&
      Object.is(scheduledDataByHash.get(hash), nextData)
    ) {
      return;
    }
    scheduledDataByHash.set(hash, nextData);
    schedule();
  });
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);

  return () => {
    stopped = true;
    pausedPersistenceClients.delete(queryClient);
    serializedQueriesByClient.delete(queryClient);
    if (activeFlushers.get(queryClient) === flush) {
      activeFlushers.delete(queryClient);
    }
    if (lastStartedQueryClient === queryClient) {
      lastStartedQueryClient = null;
    }
    unsubscribe();
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("beforeunload", flush);
    cancelScheduled();
    scheduledDataByHash.clear();
  };
}

/** Remove persisted entries when a tenant is left or an account logs out. */
export function clearPersistedQueryCache(options?: {
  workspaceId?: string;
  all?: boolean;
}): void {
  clearGeneration += 1;
  const storage = getStorage();
  if (!storage) return;

  try {
    if (options?.all) {
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
      }
      return;
    }

    if (options?.workspaceId) {
      const suffix = `:${encodeScopePart(options.workspaceId)}`;
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith(STORAGE_PREFIX) && key.endsWith(suffix)) {
          storage.removeItem(key);
        }
      }
      return;
    }

    const scope = activeScope();
    if (scope) storage.removeItem(storageKey(scope.storageScope));
  } catch {
    // Storage is an optimization; cleanup failures are non-fatal.
  }
}
