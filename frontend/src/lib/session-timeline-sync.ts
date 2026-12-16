import { apiClient, ApiError, type ApiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import type { Message, MessageListPage } from '@/types/sessions'

export const VISIBLE_TIMELINE_POLL_MS = 10_000

type CachedTimelinePage = {
  etag: string | null
  page: MessageListPage
  path: string
  beforeId: string | undefined
}

const activeTimelines = new Set<WeakRef<ConditionalSessionTimeline>>()

function registerTimelineInstance(instance: ConditionalSessionTimeline): void {
  if (typeof WeakRef === 'undefined') return
  for (const ref of activeTimelines) {
    if (ref.deref() === undefined) activeTimelines.delete(ref)
  }
  activeTimelines.add(new WeakRef(instance))
}

/** One currently mounted timeline, bounded to the same latest page as normal history. */
export class ConditionalSessionTimeline {
  private cached = new Map<string, CachedTimelinePage>()
  private scope = ''
  private readonly client: Pick<ApiClient, 'getConditional'>
  private readonly identity: () => string
  constructor(client: Pick<ApiClient, 'getConditional'> = apiClient,
    identity: () => string = () => JSON.stringify([apiClient.baseUrl, authStore.getAccessToken(), authStore.getWorkspaceId()])) {
    this.client = client; this.identity = identity
    registerTimelineInstance(this)
  }

  get cachedPageCount(): number {
    return this.cached.size
  }

  /**
   * Trims cached message pages per session down to at most `maxPagesPerSession`
   * (retaining the latest page and most recently accessed pages first) so
   * backgrounding frees large message arrays from JS heap.
   */
  trimCache(maxPagesPerSession = 2): number {
    const limit = Math.max(0, Math.floor(maxPagesPerSession))
    if (this.cached.size === 0) return 0
    if (limit === 0) {
      const removed = this.cached.size
      this.cached.clear()
      return removed
    }

    const keysByPath = new Map<string, string[]>()
    for (const [key, entry] of this.cached.entries()) {
      const list = keysByPath.get(entry.path)
      if (list) list.push(key)
      else keysByPath.set(entry.path, [key])
    }

    let removed = 0
    for (const keys of keysByPath.values()) {
      if (keys.length <= limit) continue
      // Prefer keeping the latest page (beforeId === undefined) plus the most
      // recently touched pages (at the tail of the Map insertion order).
      const keep = new Set<string>()
      for (let i = keys.length - 1; i >= 0 && keep.size < limit; i -= 1) {
        const key = keys[i]!
        if (this.cached.get(key)?.beforeId === undefined) {
          keep.add(key)
        }
      }
      for (let i = keys.length - 1; i >= 0 && keep.size < limit; i -= 1) {
        keep.add(keys[i]!)
      }
      for (const key of keys) {
        if (!keep.has(key)) {
          this.cached.delete(key)
          removed += 1
        }
      }
    }
    return removed
  }

  private async page(sessionId: string, limit: number, beforeId: string | undefined, signal?: AbortSignal): Promise<MessageListPage> {
    const scope = this.identity(), path = `/sessions/${encodeURIComponent(sessionId)}/messages`
    if (this.scope !== scope) { this.cached.clear(); this.scope = scope }
    const key = JSON.stringify([path, limit, beforeId]), prior = this.cached.get(key)
    const response = await this.client.getConditional<MessageListPage>(path, prior?.etag, { signal, query: { limit, before_id: beforeId, compact: 'false' } })
    if (signal?.aborted || scope !== this.identity()) throw new DOMException('Conversation identity changed', 'AbortError')
    if (response.notModified && prior) {
      // Refresh LRU position so recently validated pages survive trimming.
      this.cached.delete(key)
      this.cached.set(key, prior)
      return prior.page
    }
    if (!response.data) throw new Error('会话同步未返回可用内容，请刷新重试')
    this.cached.delete(key)
    this.cached.set(key, { etag: response.etag, page: response.data, path, beforeId })
    if (this.cached.size > 64) this.cached.delete(this.cached.keys().next().value!)
    return response.data
  }

  async read(sessionId: string, limit: number, signal?: AbortSignal, previous: readonly Message[] = [], retryMovedCursor = true): Promise<MessageListPage> {
    let page = await this.page(sessionId, limit, undefined, signal)
    let items = page.items
    const known = new Set(previous.map(item => item.id))
    const target = Math.max(limit, previous.length + items.filter(item => !known.has(item.id)).length)
    // Revalidate only pages the user already opened. Latest-only comparisons
    // cannot observe an edit/deletion in the older visible part of the timeline.
    while (items.length < target && page.has_more_before && items[0]) {
      let older: MessageListPage
      try { older = await this.page(sessionId, limit, items[0].id, signal) }
      catch (error) {
        // A just-deleted page cursor is not proof that the conversation vanished.
        if (error instanceof ApiError && error.status === 404) {
          if (retryMovedCursor) return this.read(sessionId, limit, signal, previous, false)
          throw new DOMException('Timeline cursor moved', 'AbortError')
        }
        throw error
      }
      if (!older.items.length) { page = older; break }
      const ids = new Set(items.map(item => item.id))
      const additional = older.items.filter(item => !ids.has(item.id))
      if (!additional.length) break
      items = [...additional, ...items]
      page = older
    }
    return { ...page, items, oldest_id: items[0]?.id ?? null, newest_id: items.at(-1)?.id ?? null }
  }
}

export function timelinePollInterval(sessionId: string, localStreaming: boolean, status: string): number | false {
  return sessionId && sessionId !== 'new' && !localStreaming && status !== 'streaming' && status !== 'submitted'
    ? VISIBLE_TIMELINE_POLL_MS : false
}

/** A timeline response can arrive after the live stream has updated the query cache. */
export async function readVisibleSessionTimeline(timeline: ConditionalSessionTimeline, sessionId: string, limit: number, options: {
  signal?: AbortSignal
  previous: readonly Message[]
  isStreaming: () => boolean
  current: () => Message[] | undefined
  onPage: (page: MessageListPage) => void
}): Promise<Message[]> {
  const page = await timeline.read(sessionId, limit, options.signal, options.previous)
  const current = options.current()
  // The stream can finish and reconcile durable messages before this older GET returns.
  if (current !== undefined && current !== options.previous) return current
  // The live overlay can outlast the history cache when switching sessions.
  // Protect existing rows, but let an empty timeline hydrate during the stream.
  if (options.isStreaming() && options.previous.length > 0) {
    return current ?? [...options.previous]
  }
  options.onPage(page)
  return page.items
}

/**
 * Trims all live `ConditionalSessionTimeline` instances down to at most
 * `maxPagesPerSession` cached pages per session, reclaiming large message
 * arrays when the mobile/PWA shell enters the background.
 */
export function trimSessionTimelineCache(maxPagesPerSession = 2): number {
  let removed = 0
  for (const ref of activeTimelines) {
    const instance = ref.deref()
    if (!instance) {
      activeTimelines.delete(ref)
      continue
    }
    removed += instance.trimCache(maxPagesPerSession)
  }
  return removed
}
