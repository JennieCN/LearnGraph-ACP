/* LearnGraph Web shell cache.
 *
 * The HTML shell uses fast network-first with a 600ms timeout so weak networks
 * immediately render the cached shell without a blank screen while refreshing
 * in the background. Hashed Vite resources are cache-first; local caches stay
 * enough to reopen the UI during a short outage, while API data continues to
 * use the app's own persistence.
 */
const SHELL_CACHE = 'learngraph-shell-v18'
const ASSET_CACHE = 'learngraph-assets-v18'
const MAX_CACHED_ASSETS = 240
const NAVIGATE_NETWORK_TIMEOUT_MS = 600
const ROUTES = ['/', '/auth/login', '/auth/change-password']
const CACHEABLE_STATUS = 200
const DEFERRED_HEAVY_ASSET_PATTERN =
  /^\/assets\/(?:monaco|pptx-preview|markdown-render|composer-editor|mermaid|recharts|epub-zip|vendor~(?:pdf|wasm|exceljs|emacs-lisp|twig))[-.]/i

function isCoreShellAsset(assetPath) {
  if (!assetPath || !assetPath.startsWith('/assets/')) return false
  if (DEFERRED_HEAVY_ASSET_PATTERN.test(assetPath)) return false
  if (/\.worker-[A-Za-z0-9_-]+\.js$/i.test(assetPath)) return false
  return true
}

function extractCoreShellAssets(html) {
  const assets = new Set()
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
    const asset = match[1]
    if (isCoreShellAsset(asset)) assets.add(asset)
  }
  return assets
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE)
    const assetCache = await caches.open(ASSET_CACHE)
    const assets = new Set()
    await Promise.allSettled(ROUTES.map(async (route) => {
      try {
        const response = await fetch(route, { cache: 'no-cache', credentials: 'include' })
        if (response.ok) {
          const html = await response.clone().text()
          if (route === '/') {
            for (const asset of extractCoreShellAssets(html)) assets.add(asset)
          }
          await cache.put(route, response)
        }
      } catch {
        // A failed optional route must not discard the shell installed from /.
      }
    }))
    if (assets.size > 0) {
      await Promise.allSettled([...assets].map(async (asset) => {
        try {
          const response = await fetch(asset, {
            cache: 'force-cache',
            credentials: 'include',
            // The HTML declares crossorigin module links. Matching that mode avoids
            // storing a response the page's module loader cannot reuse.
            mode: 'cors',
          })
          if (response.ok) await assetCache.put(asset, response)
        } catch {
          // Optional lazy CSS/worker failures must not invalidate the whole shell.
        }
      }))
    }
    await self.skipWaiting()
  })())
})

async function pruneAssetCache() {
  const assetCache = await caches.open(ASSET_CACHE)
  const keys = await assetCache.keys()
  if (keys.length <= MAX_CACHED_ASSETS) return
  const overflow = keys.length - MAX_CACHED_ASSETS
  await Promise.all(keys.slice(0, overflow).map((key) => assetCache.delete(key)))
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, ASSET_CACHE])
    const names = await caches.keys()
    await Promise.all(names.filter((name) => name.startsWith('learngraph-') && !keep.has(name))
      .map((name) => caches.delete(name)))
    await pruneAssetCache().catch(() => undefined)
    await self.clients.claim()
  })())
})

function isHashedAsset(pathname) {
  const stem = pathname.split('/').pop()?.replace(/\.[^.]+$/, '') || ''
  return pathname.startsWith('/assets/') && /-[A-Za-z0-9_-]{8,}$/.test(stem)
}

function isCacheableRequest(request) {
  const url = new URL(request.url)
  const accept = request.headers.get('accept') || ''
  if (accept.includes('text/event-stream')) return false
  if (url.pathname === '/manifest.webmanifest' || url.pathname === '/learngraph-sw.js') return false
  return request.method === 'GET' && url.origin === self.location.origin &&
    !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/__lg_renderer_v1/')
}

async function cacheResponse(cache, key, response) {
  if (response.status === CACHEABLE_STATUS && ['basic', 'cors'].includes(response.type)) {
    await cache.put(key, response.clone())
  }
  return response
}

async function networkFirstWithTimeout(request, timeoutMs = NAVIGATE_NETWORK_TIMEOUT_MS, waitUntil) {
  const cache = await caches.open(SHELL_CACHE)
  const pathname = new URL(request.url).pathname
  const fetchAndCache = (async () => {
    const response = await fetch(request, { cache: 'no-cache', credentials: 'include' })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    await cacheResponse(cache, request, response)
    const contentType = response.headers.get('content-type') || ''
    if (pathname !== '/' && contentType.includes('text/html') && !pathname.startsWith('/auth/')) {
      await cacheResponse(cache, '/', response)
    }
    return response
  })()

  const cached =
    (await cache.match(request)) ||
    (await cache.match(pathname)) ||
    (await cache.match('/'))

  if (!cached) {
    try {
      return await fetchAndCache
    } catch {
      return Response.error()
    }
  }

  const backgroundRefresh = fetchAndCache.catch(() => null)
  let timerId = null
  const timeoutPromise = new Promise((resolve) => {
    timerId = setTimeout(() => {
      timerId = null
      resolve(null)
    }, timeoutMs)
  })

  const networkWinner = await Promise.race([
    backgroundRefresh.then((response) => {
      if (timerId !== null) {
        clearTimeout(timerId)
        timerId = null
      }
      return response
    }),
    timeoutPromise,
  ])

  if (networkWinner) {
    return networkWinner
  }

  if (typeof waitUntil === 'function') {
    waitUntil(backgroundRefresh)
  }
  return cached
}

async function cacheFirst(request) {
  const cache = await caches.open(ASSET_CACHE)
  const hit = (await cache.match(request)) || (await cache.match(new URL(request.url).pathname))
  if (hit) return hit
  const response = await fetch(request)
  // Module requests are often CORS-mode even on the same origin. Cache by URL,
  // not by the original Request, so a precached basic response can be reused.
  if (response.status === CACHEABLE_STATUS && ['basic', 'cors'].includes(response.type)) {
    await cache.put(new URL(request.url).pathname, response.clone())
    void pruneAssetCache().catch(() => undefined)
  }
  return response
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (!isCacheableRequest(request)) return
  const url = new URL(request.url)
  // The desktop launcher ticket is single-use. Intercepting it makes WebKit
  // fetch the navigation twice (the second request hits the used ticket and
  // fails), and a cached ticket could never log in again.
  if (url.pathname.startsWith('/__desktop/start/')) return
  if (request.mode === 'navigate') {
    event.respondWith(
      networkFirstWithTimeout(request, NAVIGATE_NETWORK_TIMEOUT_MS, (promise) => event.waitUntil(promise)),
    )
  } else if (isHashedAsset(url.pathname)) {
    event.respondWith(cacheFirst(request))
  }
})

const DEFAULT_NOTIFICATION_ICON = '/icons/icon-192.png?v=icon-v2'

function parsePushPayload(event) {
  const fallback = {
    title: 'LearnGraph',
    body: '后台任务已完成，点此查看结果。',
    url: '/',
    tag: 'learngraph-default',
  }
  if (!event.data) return fallback
  try {
    const parsed = event.data.json()
    if (parsed && typeof parsed === 'object') {
      return {
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : fallback.title,
        body: typeof parsed.body === 'string' ? parsed.body : fallback.body,
        url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : fallback.url,
        tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag.trim() : fallback.tag,
      }
    }
  } catch {
    try {
      const text = event.data.text()
      if (text && text.trim()) {
        return { ...fallback, body: text.trim() }
      }
    } catch {
      // Ignore unreadable payload and show fallback notification.
    }
  }
  return fallback
}

function resolveSameOriginTarget(rawUrl) {
  try {
    const resolved = new URL(rawUrl || '/', self.location.origin)
    if (resolved.origin !== self.location.origin) {
      return new URL('/', self.location.origin)
    }
    return resolved
  } catch {
    return new URL('/', self.location.origin)
  }
}

self.addEventListener('push', (event) => {
  const payload = parsePushPayload(event)
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: DEFAULT_NOTIFICATION_ICON,
      badge: DEFAULT_NOTIFICATION_ICON,
      tag: payload.tag,
      data: { url: payload.url },
    }),
  )
})

async function requestClientSpaNavigate(client, relativeTarget, timeoutMs = 400) {
  if (typeof MessageChannel === 'undefined') {
    try {
      client.postMessage({ type: 'learngraph:push-navigate', url: relativeTarget })
      return true
    } catch {
      return false
    }
  }
  return await new Promise((resolve) => {
    let settled = false
    const channel = new MessageChannel()
    const finish = (acked) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      channel.port1.onmessage = null
      try {
        channel.port1.close()
      } catch {
        // Ignore close errors.
      }
      resolve(acked)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    channel.port1.onmessage = (ackEvent) => {
      finish(Boolean(ackEvent?.data?.ok))
    }
    try {
      client.postMessage(
        { type: 'learngraph:push-navigate', url: relativeTarget },
        [channel.port2],
      )
    } catch {
      finish(false)
    }
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const rawUrl = event.notification?.data?.url || '/'
  const target = resolveSameOriginTarget(rawUrl)
  const relativeTarget = `${target.pathname}${target.search}${target.hash}`

  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    })
    const sameOriginClients = windowClients.filter((client) => {
      try {
        return new URL(client.url).origin === self.location.origin
      } catch {
        return false
      }
    })
    const existing =
      sameOriginClients.find((client) => client.focused) ||
      sameOriginClients.find((client) => client.visibilityState === 'visible') ||
      sameOriginClients[0]

    if (existing) {
      try {
        if ('focus' in existing) await existing.focus()
      } catch {
        // Focus may fail on locked screens; still attempt navigation.
      }
      const handledBySpa = await requestClientSpaNavigate(existing, relativeTarget, 400)
      if (handledBySpa) return
      if ('navigate' in existing && existing.url !== target.href) {
        try {
          await existing.navigate(target.href)
          return
        } catch {
          // If navigate() is restricted in standalone WebKit, leave the focused window intact.
        }
      }
      return
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(target.href)
    }
  })())
})
