const CACHE_SCRIPT = '/learngraph-sw.js'
export const WEB_SHELL_VERSION = 'v17'
export const WEB_SHELL_CACHE_BUSTER = '2026-12-17-ios-pwa-v17'
const RELOAD_GUARD_KEY = 'lg:sw-controllerchange-reloaded'

export interface WebShellUpdateSnapshot {
  hasPendingUpdate: boolean
  version: string
  cacheBuster: string
}

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null
let controllerChangeBound = false
let pendingUpdate = false
let pendingUpdateMarker: string | null = null
let observedRegistrations = new WeakSet<ServiceWorkerRegistration>()
const updateListeners = new Set<() => void>()

let cachedSnapshot: WebShellUpdateSnapshot = {
  hasPendingUpdate: false,
  version: WEB_SHELL_VERSION,
  cacheBuster: WEB_SHELL_CACHE_BUSTER,
}

function emitUpdateChange() {
  if (cachedSnapshot.hasPendingUpdate === pendingUpdate) return
  cachedSnapshot = {
    hasPendingUpdate: pendingUpdate,
    version: WEB_SHELL_VERSION,
    cacheBuster: WEB_SHELL_CACHE_BUSTER,
  }
  for (const listener of updateListeners) {
    listener()
  }
}

function markPendingUpdate(marker: string) {
  try {
    if (window.sessionStorage.getItem(RELOAD_GUARD_KEY) === marker) return
  } catch {
    // Ignore storage restriction.
  }
  pendingUpdateMarker = marker
  pendingUpdate = true
  emitUpdateChange()
}

function isSecureShellContext() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false
  return window.isSecureContext || ['localhost', '127.0.0.1'].includes(window.location.hostname)
}

function bindControllerChangeNotice() {
  if (controllerChangeBound || !isSecureShellContext()) return
  const sw = navigator.serviceWorker
  // Only announce an update when an older controller was already active at page boot;
  // first-time install (null -> controller) should never prompt for a reload.
  const hadControllerOnStart = Boolean(sw.controller)
  controllerChangeBound = true
  if (!hadControllerOnStart) return

  const onControllerChange = () => {
    const nextController = sw.controller
    if (!nextController) return
    const marker = nextController.scriptURL || WEB_SHELL_CACHE_BUSTER
    // Non-disruptive update: publish a subscribable event instead of forcing
    // window.location.reload() mid-stream or mid-practice.
    markPendingUpdate(marker)
  }

  sw.addEventListener('controllerchange', onControllerChange)
}

function observeRegistrationUpdates(registration: ServiceWorkerRegistration) {
  if (registration.waiting && navigator.serviceWorker?.controller) {
    markPendingUpdate(registration.waiting.scriptURL || WEB_SHELL_CACHE_BUSTER)
  }
  if (observedRegistrations.has(registration)) return
  observedRegistrations.add(registration)
  if (typeof registration.addEventListener !== 'function') return
  registration.addEventListener('updatefound', () => {
    const installing = registration.installing
    if (!installing || typeof installing.addEventListener !== 'function') return
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed' && navigator.serviceWorker?.controller) {
        markPendingUpdate(installing.scriptURL || WEB_SHELL_CACHE_BUSTER)
      }
    })
  })
}

export function subscribeWebShellUpdate(listener: () => void): () => void {
  updateListeners.add(listener)
  return () => {
    updateListeners.delete(listener)
  }
}

export function getWebShellUpdateSnapshot(): WebShellUpdateSnapshot {
  return cachedSnapshot
}

export function dismissWebShellUpdate() {
  if (pendingUpdateMarker) {
    try {
      window.sessionStorage.setItem(RELOAD_GUARD_KEY, pendingUpdateMarker)
    } catch {
      // Ignore storage errors.
    }
  }
  pendingUpdate = false
  emitUpdateChange()
}

export function applyPendingWebShellUpdate() {
  if (pendingUpdateMarker) {
    try {
      window.sessionStorage.setItem(RELOAD_GUARD_KEY, pendingUpdateMarker)
    } catch {
      // Ignore storage errors.
    }
  }
  pendingUpdate = false
  emitUpdateChange()
  try {
    window.location.reload()
  } catch {
    // Ignore reload errors in non-browser environments.
  }
}

/** The shell cache is optional; storage/network restrictions must never break the app. */
export function registerWebShellCache(): Promise<ServiceWorkerRegistration | null> {
  if (!isSecureShellContext()) return Promise.resolve(null)
  if (registrationPromise) return registrationPromise

  bindControllerChangeNotice()

  const pending = navigator.serviceWorker
    .register(CACHE_SCRIPT, {
      scope: '/',
      updateViaCache: 'none',
    })
    .then((registration) => {
      observeRegistrationUpdates(registration)
      return registration
    })
    .catch(() => {
      if (registrationPromise === pending) {
        registrationPromise = null
      }
      return null
    })

  registrationPromise = pending
  return pending
}

export async function updateWebShellCache(): Promise<ServiceWorkerRegistration | null> {
  const registration = await registerWebShellCache()
  if (!registration) return null
  await registration.update().catch(() => undefined)
  observeRegistrationUpdates(registration)
  return registration
}

/** Reset module-level registration cache (for unit tests only). */
export function __resetWebShellCacheForTests() {
  registrationPromise = null
  controllerChangeBound = false
  pendingUpdate = false
  pendingUpdateMarker = null
  observedRegistrations = new WeakSet<ServiceWorkerRegistration>()
  cachedSnapshot = {
    hasPendingUpdate: false,
    version: WEB_SHELL_VERSION,
    cacheBuster: WEB_SHELL_CACHE_BUSTER,
  }
  updateListeners.clear()
}
