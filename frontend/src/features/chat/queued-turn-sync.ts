import type { QueuedTurnRecord } from "@/api/queued-turns";

export interface SyncableQueuedItem {
  id: string;
  serverTurnId?: string;
  idempotencyKey?: string;
  workspaceId: string;
  sessionId: string;
  text: string;
  files: unknown[];
  pendingFiles: unknown[];
  stickers: unknown[];
  longPaste: string | null;
  generationMode: "text" | "image";
  requireStreamSvg?: boolean;
  imageSize: string;
  queuedAt: number;
}

export interface MergeServerQueuedTurnsOptions {
  /**
   * Client request IDs (local queue item `id` / server `client_request_id`)
   * already dispatched directly by this client. Any server record matching one
   * of these IDs is filtered out instead of being re-inserted into the local
   * queue, preventing double-send races when local dispatch beats enqueue/sync.
   */
  dispatchedClientRequestIds?: ReadonlySet<string>;
  /**
   * Optional callback invoked for each server-side queued record filtered out
   * because its `client_request_id` was already dispatched locally (e.g. so the
   * caller can asynchronously invoke `completeQueuedTurn`).
   */
  onDroppedDispatchedServerTurn?: (record: QueuedTurnRecord) => void;
}

export function serverTurnToQueueItem<T extends SyncableQueuedItem>(
  record: QueuedTurnRecord,
  defaults: {
    workspaceId: string;
    sessionId: string;
    defaultImageSize: T["imageSize"];
  },
): T {
  const payload = record.payload ?? {};
  const generationMode =
    payload.generation_mode === "image" ? "image" : "text";
  const imageSize =
    typeof payload.image_size === "string" && payload.image_size
      ? payload.image_size
      : defaults.defaultImageSize;
  const idempotencyKey =
    typeof payload.idempotency_key === "string" && payload.idempotency_key
      ? payload.idempotency_key
      : undefined;
  const parsedTime = Date.parse(record.created_at);
  return {
    id: record.client_request_id || record.id,
    serverTurnId: record.id,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    workspaceId: defaults.workspaceId,
    sessionId: defaults.sessionId,
    text: record.content,
    files: [],
    pendingFiles: Array.isArray(payload.pending_files)
      ? payload.pending_files
      : [],
    stickers: Array.isArray(payload.stickers) ? payload.stickers : [],
    longPaste: null,
    generationMode,
    requireStreamSvg: payload.require_stream_svg === true,
    imageSize,
    queuedAt: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
  } as unknown as T;
}

/**
 * Merge server-backed queued turns with local-only items (such as unsent local
 * File blobs that cannot survive cross-device serialization). Server ordering
 * is authoritative for server-backed items.
 */
export function mergeServerQueuedTurns<T extends SyncableQueuedItem>(
  localItems: readonly T[],
  serverRecords: readonly QueuedTurnRecord[] | null | undefined,
  defaults: {
    workspaceId: string;
    sessionId: string;
    defaultImageSize: T["imageSize"];
  },
  options?: MergeServerQueuedTurnsOptions,
): T[] {
  const safeLocal = Array.isArray(localItems) ? localItems : [];
  const safeServer = Array.isArray(serverRecords) ? serverRecords : [];
  const dispatchedIds = options?.dispatchedClientRequestIds;
  const localByServerId = new Map<string, T>();
  const localByClientId = new Map<string, T>();
  for (const item of safeLocal) {
    if (item.serverTurnId) localByServerId.set(item.serverTurnId, item);
    localByClientId.set(item.id, item);
  }

  const matchedLocalIds = new Set<string>();
  const merged: T[] = [];

  for (const record of safeServer) {
    if (!record || record.status !== "queued") continue;
    const isAlreadyDispatched = Boolean(
      dispatchedIds &&
        ((record.client_request_id && dispatchedIds.has(record.client_request_id)) ||
          dispatchedIds.has(record.id)),
    );
    if (isAlreadyDispatched) {
      if (record.client_request_id) matchedLocalIds.add(record.client_request_id);
      matchedLocalIds.add(record.id);
      options?.onDroppedDispatchedServerTurn?.(record);
      continue;
    }
    const existing =
      localByServerId.get(record.id) ??
      localByClientId.get(record.client_request_id);
    if (existing) {
      matchedLocalIds.add(existing.id);
      merged.push({
        ...existing,
        serverTurnId: record.id,
        text: record.content,
      });
    } else {
      merged.push(serverTurnToQueueItem<T>(record, defaults));
    }
  }

  // Retain local-only items that have not been assigned a serverTurnId yet
  // (raw local File blobs, offline items, or in-flight enqueue calls).
  // Items that HAD a serverTurnId but disappeared from the server list were
  // cancelled/dispatched on another tab or worker and are dropped cleanly.
  for (const item of safeLocal) {
    if (matchedLocalIds.has(item.id)) continue;
    if (dispatchedIds?.has(item.id)) continue;
    if (item.serverTurnId) continue;
    merged.push(item);
  }

  return merged;
}
