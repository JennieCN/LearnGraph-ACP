const CACHE_SCRIPT = '/learngraph-sw.js'
const CACHE_BUSTER = '2026-12-16-ios-pwa-v7'
const RELOAD_GUARD_KEY = 'lg:sw-controllerchange-reloaded'

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null
let controllerChangeBound = false
let reloadScheduled = false

function isSecureShellContext() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false
  return window.isSecureContext || ['localhost', '127.0.0.1'].includes(window.location.hostname)
}

function isUserTyping(): boolean {
  if (typeof document === 'undefined') return false
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  if (active.isContentEditable) return true
  const tag = active.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function performSafeReload() {
  if (reloadScheduled) return
  reloadScheduled = true
  try {
    window.location.reload()
  } catch {
    reloadScheduled = false
  }
}

function bindControllerChangeReload() {
  if (controllerChangeBound || !isSecureShellContext()) return
  const sw = navigator.serviceWorker
  // Only reload when an older controller was already active at page boot;
  // first-time install (null -> controller) should never reload the page.
  const hadControllerOnStart = Boolean(sw.controller)
  controllerChangeBound = true
  if (!hadControllerOnStart) return

  const onControllerChange = () => {
    const nextController = sw.controller
    if (!nextController) return
    const marker = nextController.scriptURL || CACHE_BUSTER
    try {
      if (window.sessionStorage.getItem(RELOAD_GUARD_KEY) === marker) return
      window.sessionStorage.setItem(RELOAD_GUARD_KEY, marker)
    } catch {
      // If sessionStorage is unavailable, still allow at most one reload in this runtime.
      if (reloadScheduled) return
    }

    if (document.visibilityState === 'visible' && !isUserTyping()) {
      performSafeReload()
      return
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      document.removeEventListener('visibilitychange', onVisible)
      performSafeReload()
    }
    document.addEventListener('visibilitychange', onVisible)
  }

  sw.addEventListener('controllerchange', onControllerChange, { once: true })
}

/** The shell cache is optional; storage/network restrictions must never break the app. */
export function registerWebShellCache(): Promise<ServiceWorkerRegistration | null> {
  if (!isSecureShellContext()) return Promise.resolve(null)
  if (registrationPromise) return registrationPromise

  bindControllerChangeReload()

  const pending = navigator.serviceWorker
    .register(`${CACHE_SCRIPT}?v=${CACHE_BUSTER}`, {
      scope: '/',
      updateViaCache: 'none',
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
  return registration
}

/** Reset module-level registration cache (for unit tests only). */
export function __resetWebShellCacheForTests() {
  registrationPromise = null
  controllerChangeBound = false
  reloadScheduled = false
}
