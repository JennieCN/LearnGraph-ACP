import {
  dehydrate,
  hydrate,
  type DehydratedState,
  type QueryClient,
} from "@tanstack/react-query";

import { authStore } from "@/api/auth-store";

/**
 * Two-tier persistence layer for the React Query cache:
 *
 * 1. Fast-boot sync shell in `localStorage` (compact budget when IndexedDB is
 *    available) so a cold start paints workspace metadata & recent small
 *    queries synchronously before React's first render without blocking the
 *    main thread on multi-megabyte `localStorage.setItem` calls.
 * 2. Deep offline cache in IndexedDB (`learngraph-query-cache-v1`, up to 12 MB
 *    per scope / 6 MB per query) written asynchronously so long 11+ turn chats
 *    and full graph outlines survive subway/offline reloads without hitting the
 *    1.5M-char localStorage ceiling.
 *
 * When IndexedDB is unavailable or restricted (e.g. Safari private mode,
 * restricted WebViews, or JSDOM tests), persistence degrades cleanly to
 * `localStorage` (up to 2M chars) and finally to a no-op without throwing.
 */
const STORAGE_PREFIX = "learngraph:query-cache:v1:";
const CACHE_VERSION = 1;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

// IndexedDB deep offline store limits (characters ~= UTF-8 bytes for JSON).
export const IDB_DATABASE_NAME = "learngraph-query-cache-v1";
const IDB_STORE_NAME = "snapshots";
const IDB_DATABASE_VERSION = 1;
const IDB_MAX_CACHE_CHARS = 12_000_000;
const IDB_MAX_QUERY_CHARS = 6_000_000;

// Compact synchronous shell kept in localStorage when IndexedDB is active.
const SYNC_SHELL_MAX_CACHE_CHARS = 350_000;
const SYNC_SHELL_MAX_QUERY_CHARS = 120_000;

// Fallback localStorage limits when IndexedDB is unavailable/blocked.
const FALLBACK_MAX_CACHE_CHARS = 2_000_000;
const FALLBACK_MAX_QUERY_CHARS = 1_500_000;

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

type IdbSnapshotRecord = {
  scope: string;
  version: number;
  savedAt: number;
  raw: string;
};

type CacheScope = {
  identity: string;
  storageScope: string;
  workspaceId: string;
};

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window.localStorage;
    if (
      !storage ||
      typeof storage.getItem !== "function" ||
      typeof storage.setItem !== "function"
    ) {
      return null;
    }
    return storage;
  } catch {
    return null;
  }
}

function getIndexedDbFactory(): IDBFactory | null {
  try {
    if (typeof indexedDB === "undefined" || !indexedDB) return null;
    if (typeof indexedDB.open !== "function") return null;
    return indexedDB;
  } catch {
    return null;
  }
}

let cachedIdbPromise: Promise<IDBDatabase | null> | null = null;
let cachedIdbFactory: IDBFactory | null = null;
let idbDisabledForSession = false;
let idbOpQueue: Promise<void> = Promise.resolve();

function resetIdbConnection(): void {
  cachedIdbPromise = null;
  cachedIdbFactory = null;
}

function openIdbDatabase(): Promise<IDBDatabase | null> {
  if (idbDisabledForSession) return Promise.resolve(null);
  const factory = getIndexedDbFactory();
  if (!factory) return Promise.resolve(null);
  if (cachedIdbPromise && cachedIdbFactory === factory) {
    return cachedIdbPromise;
  }

  cachedIdbFactory = factory;
  const opening = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      if (!db && cachedIdbPromise === opening) {
        resetIdbConnection();
      }
      resolve(db);
    };

    try {
      const request = factory.open(IDB_DATABASE_NAME, IDB_DATABASE_VERSION);
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
            db.createObjectStore(IDB_STORE_NAME, { keyPath: "scope" });
          }
        } catch {
          // Handled by onerror / catch below.
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close errors.
          }
          if (cachedIdbPromise === opening) {
            resetIdbConnection();
          }
        };
        finish(db);
      };
      request.onerror = () => {
        finish(null);
      };
      request.onblocked = () => {
        finish(null);
      };
    } catch {
      idbDisabledForSession = true;
      finish(null);
    }
  });

  cachedIdbPromise = opening;
  return opening;
}

function enqueueIdbWork<T>(task: () => Promise<T>): Promise<T> {
  const result = idbOpQueue.then(task, task);
  idbOpQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function readIdbSnapshot(scopeKey: string): Promise<string | null> {
  const db = await openIdbDatabase();
  if (!db) return null;
  return await new Promise<string | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE_NAME, "readonly");
      const store = tx.objectStore(IDB_STORE_NAME);
      const request = store.get(scopeKey);
      request.onsuccess = () => {
        const record = request.result as IdbSnapshotRecord | undefined;
        if (record && typeof record.raw === "string") {
          resolve(record.raw);
        } else {
          resolve(null);
        }
      };
      request.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resetIdbConnection();
      resolve(null);
    }
  });
}

async function writeIdbSnapshot(
  scopeKey: string,
  raw: string,
  savedAt: number,
): Promise<boolean> {
  const db = await openIdbDatabase();
  if (!db) return false;
  return await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE_NAME, "readwrite");
      const store = tx.objectStore(IDB_STORE_NAME);
      const record: IdbSnapshotRecord = {
        scope: scopeKey,
        version: CACHE_VERSION,
        savedAt,
        raw,
      };
      const request = store.put(record);
      let completed = false;
      const done = (ok: boolean) => {
        if (completed) return;
        completed = true;
        resolve(ok);
      };
      tx.oncomplete = () => done(true);
      tx.onerror = () => done(false);
      tx.onabort = () => done(false);
      request.onerror = () => done(false);
    } catch {
      resetIdbConnection();
      resolve(false);
    }
  });
}

async function deleteIdbSnapshots(options: {
  scope?: string;
  workspaceSuffix?: string;
  all?: boolean;
}): Promise<void> {
  const db = await openIdbDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE_NAME, "readwrite");
      const store = tx.objectStore(IDB_STORE_NAME);
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      tx.oncomplete = done;
      tx.onerror = done;
      tx.onabort = done;

      if (options.all) {
        store.clear();
        return;
      }
      if (options.scope) {
        store.delete(options.scope);
        return;
      }
      if (options.workspaceSuffix) {
        const suffix = options.workspaceSuffix;
        if (typeof store.getAllKeys === "function") {
          const keysReq = store.getAllKeys();
          keysReq.onsuccess = () => {
            const keys = Array.isArray(keysReq.result) ? keysReq.result : [];
            for (const key of keys) {
              if (typeof key === "string" && key.endsWith(suffix)) {
                store.delete(key);
              }
            }
          };
        } else if (typeof store.openCursor === "function") {
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            if (typeof cursor.key === "string" && cursor.key.endsWith(suffix)) {
              cursor.delete();
            }
            cursor.continue();
          };
        }
        return;
      }
      done();
    } catch {
      resetIdbConnection();
      resolve();
    }
  });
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
  if (
    queryKey[2] === "live-chat-messages" ||
    queryKey[2] === "paper-search-ui"
  ) {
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
  // future credential-bearing endpoint into browser storage just because it
  // was added under the normal workspace namespace.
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
const hydrationPromisesByClient = new WeakMap<QueryClient, Promise<number>>();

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
 * `queryClient` to reclaim JS heap while backgrounded.
 * Persisted data already written to IndexedDB / `localStorage` is untouched;
 * subsequent writes re-serialize on demand.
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

function safeWriteLocalStorage(key: string, value: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Quota errors and Safari private browsing policies are non-fatal.
  }
}

function persistQueryCache(queryClient: QueryClient): void {
  if (pausedPersistenceClients.has(queryClient)) return;
  const scope = activeScope();
  if (!scope) return;

  const hasIdb = !idbDisabledForSession && getIndexedDbFactory() !== null;
  const storage = getStorage();
  if (!hasIdb && !storage) return;

  const maxQueryChars = hasIdb ? IDB_MAX_QUERY_CHARS : FALLBACK_MAX_QUERY_CHARS;
  const savedAt = Date.now();
  const writeGeneration = clearGeneration;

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

    const prefix = `{"version":${CACHE_VERSION},"savedAt":${savedAt},"state":{"mutations":[],"queries":[`;
    const suffix = `]}}`;
    const envelopeOverhead = prefix.length + suffix.length;

    const idbKeptJson: string[] = [];
    let idbTotalChars = envelopeOverhead;

    const localMaxTotalChars = hasIdb
      ? SYNC_SHELL_MAX_CACHE_CHARS
      : FALLBACK_MAX_CACHE_CHARS;
    const localMaxQueryChars = hasIdb
      ? SYNC_SHELL_MAX_QUERY_CHARS
      : FALLBACK_MAX_QUERY_CHARS;
    const localKeptJson: string[] = [];
    let localTotalChars = envelopeOverhead;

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
          json = encoded.length <= maxQueryChars ? encoded : null;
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

      if (hasIdb) {
        const addedIdb = idbKeptJson.length > 0 ? json.length + 1 : json.length;
        if (idbTotalChars + addedIdb <= IDB_MAX_CACHE_CHARS) {
          idbKeptJson.push(json);
          keptDataByHash.set(query.queryHash, query.state.data);
          idbTotalChars += addedIdb;
        }
      }

      if (json.length <= localMaxQueryChars) {
        const addedLocal =
          localKeptJson.length > 0 ? json.length + 1 : json.length;
        if (localTotalChars + addedLocal <= localMaxTotalChars) {
          localKeptJson.push(json);
          if (!hasIdb) {
            keptDataByHash.set(query.queryHash, query.state.data);
          }
          localTotalChars += addedLocal;
        }
      }
    }

    serializedQueriesByClient.set(queryClient, nextSerialized);

    const key = storageKey(scope.storageScope);
    const localSerialized = `${prefix}${localKeptJson.join(",")}${suffix}`;
    if (storage && localSerialized.length <= localMaxTotalChars) {
      safeWriteLocalStorage(key, localSerialized);
    }

    if (hasIdb) {
      const idbSerialized = `${prefix}${idbKeptJson.join(",")}${suffix}`;
      if (idbSerialized.length <= IDB_MAX_CACHE_CHARS) {
        const targetScope = scope.storageScope;
        void enqueueIdbWork(async () => {
          if (clearGeneration !== writeGeneration) return;
          const ok = await writeIdbSnapshot(
            targetScope,
            idbSerialized,
            savedAt,
          );
          // If IndexedDB failed (e.g. private mode quota / blocked), try
          // storing as much as fits in the fallback localStorage ceiling.
          if (!ok && clearGeneration === writeGeneration && storage) {
            if (
              idbSerialized.length <= FALLBACK_MAX_CACHE_CHARS &&
              idbSerialized !== localSerialized
            ) {
              safeWriteLocalStorage(key, idbSerialized);
            }
          }
        });
      }
    }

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
    if (
      parsed.version !== CACHE_VERSION ||
      typeof parsed.savedAt !== "number"
    ) {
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
        if (
          query.queryKey[2] === "live-chat-messages" ||
          query.queryKey[2] === "paper-search-ui"
        ) {
          return false;
        }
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

function mergeHydratedQueries(
  queryClient: QueryClient,
  scope: CacheScope,
  envelope: PersistedEnvelope,
  onlyIfNewer: boolean,
): number {
  const cache = queryClient.getQueryCache();
  const queriesToHydrate = onlyIfNewer
    ? envelope.state.queries.filter((persistedQuery) => {
        const existing = cache.get(persistedQuery.queryHash);
        if (!existing || existing.state.status !== "success") return true;
        return (
          persistedQuery.state.dataUpdatedAt > existing.state.dataUpdatedAt
        );
      })
    : envelope.state.queries;

  if (queriesToHydrate.length === 0) return 0;

  hydrate(queryClient, { mutations: [], queries: queriesToHydrate });

  const existingTracker = getPersistedDataMap(queryClient, scope);
  const hydratedDataByHash = new Map<string, unknown>(existingTracker ?? []);
  for (const query of queriesToHydrate) {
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
  return queriesToHydrate.length;
}

async function hydrateFromIndexedDb(
  queryClient: QueryClient,
  scope: CacheScope,
  hydrateGeneration: number,
): Promise<number> {
  if (idbDisabledForSession || !getIndexedDbFactory()) return 0;

  const raw = await enqueueIdbWork(() => readIdbSnapshot(scope.storageScope));
  if (!raw) return 0;

  // Abort if cache was cleared or user switched workspaces while reading IDB.
  if (clearGeneration !== hydrateGeneration) return 0;
  const current = activeScope();
  if (!current || current.storageScope !== scope.storageScope) return 0;

  const envelope = readEnvelope(raw, scope);
  if (!envelope) {
    void enqueueIdbWork(() =>
      deleteIdbSnapshots({ scope: scope.storageScope }),
    );
    return 0;
  }

  try {
    return mergeHydratedQueries(queryClient, scope, envelope, true);
  } catch {
    void enqueueIdbWork(() =>
      deleteIdbSnapshots({ scope: scope.storageScope }),
    );
    return 0;
  }
}

/**
 * Hydrate the active account/workspace cache before React starts rendering:
 * - Synchronously restores the compact fast-boot shell from `localStorage`.
 * - Asynchronously hydrates full large conversations & graph outlines from
 *   IndexedDB without overwriting newer live network responses.
 */
export function hydratePersistedQueryCache(queryClient: QueryClient): void {
  const scope = activeScope();
  if (!scope) return;

  const hydrateGeneration = clearGeneration;
  const storage = getStorage();
  if (storage) {
    const key = storageKey(scope.storageScope);
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch {
      raw = null;
    }
    if (raw) {
      const envelope = readEnvelope(raw, scope);
      if (!envelope) {
        try {
          storage.removeItem(key);
        } catch {
          // Ignore unavailable storage.
        }
      } else {
        try {
          mergeHydratedQueries(queryClient, scope, envelope, false);
        } catch {
          try {
            storage.removeItem(key);
          } catch {
            // Ignore unavailable storage.
          }
        }
      }
    }
  }

  if (!idbDisabledForSession && getIndexedDbFactory()) {
    const idbHydration = hydrateFromIndexedDb(
      queryClient,
      scope,
      hydrateGeneration,
    );
    hydrationPromisesByClient.set(queryClient, idbHydration);
  }
}

/**
 * Awaits the asynchronous IndexedDB hydration started by
 * `hydratePersistedQueryCache` (returns 0 immediately when IndexedDB is not
 * active or no hydration was started).
 */
export function waitForPersistedQueryCacheHydration(
  queryClient: QueryClient,
): Promise<number> {
  return hydrationPromisesByClient.get(queryClient) ?? Promise.resolve(0);
}

/**
 * Awaits all pending asynchronous IndexedDB reads/writes/deletes.
 * Primarily useful in tests and lifecycle diagnostics.
 */
export function waitForPersistedQueryCacheIdle(): Promise<void> {
  return idbOpQueue;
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
  const scope = activeScope();
  const storage = getStorage();

  if (storage) {
    try {
      if (options?.all) {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
        }
      } else if (options?.workspaceId) {
        const suffix = `:${encodeScopePart(options.workspaceId)}`;
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (key?.startsWith(STORAGE_PREFIX) && key.endsWith(suffix)) {
            storage.removeItem(key);
          }
        }
      } else if (scope) {
        storage.removeItem(storageKey(scope.storageScope));
      }
    } catch {
      // Storage is an optimization; cleanup failures are non-fatal.
    }
  }

  if (!idbDisabledForSession && getIndexedDbFactory()) {
    if (options?.all) {
      void enqueueIdbWork(() => deleteIdbSnapshots({ all: true }));
    } else if (options?.workspaceId) {
      const suffix = `:${encodeScopePart(options.workspaceId)}`;
      void enqueueIdbWork(() =>
        deleteIdbSnapshots({ workspaceSuffix: suffix }),
      );
    } else if (scope) {
      void enqueueIdbWork(() =>
        deleteIdbSnapshots({ scope: scope.storageScope }),
      );
    }
  }
}

/** Reset internal IndexedDB connection state (for unit tests only). */
export function __resetQueryPersistenceIdbForTests(): void {
  resetIdbConnection();
  idbDisabledForSession = false;
  idbOpQueue = Promise.resolve();
}
