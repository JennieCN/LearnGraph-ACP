import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

function hasUsableStorage(candidate: unknown): candidate is Storage {
  if (!candidate || typeof candidate !== 'object') return false
  const storage = candidate as Partial<Storage>
  return (
    typeof storage.getItem === 'function' &&
    typeof storage.setItem === 'function' &&
    typeof storage.removeItem === 'function' &&
    typeof storage.clear === 'function' &&
    typeof storage.key === 'function'
  )
}

const memoryStorageBackings = new WeakMap<object, Map<string, string>>()

function createMemoryStorage(): Storage {
  const backing = new Map<string, string>()

  class MemoryStorage {
    get length(): number {
      return backing.size
    }

    key(index: number): string | null {
      if (index < 0 || index >= backing.size) return null
      return Array.from(backing.keys())[index] ?? null
    }

    getItem(key: string): string | null {
      const normalized = String(key)
      return backing.has(normalized) ? (backing.get(normalized) ?? null) : null
    }

    setItem(key: string, value: string): void {
      backing.set(String(key), String(value))
    }

    removeItem(key: string): void {
      backing.delete(String(key))
    }

    clear(): void {
      backing.clear()
    }
  }

  // Bind prototype methods onto Storage.prototype when missing/broken so
  // `vi.spyOn(Storage.prototype, 'setItem')` intercepts polyfilled storage calls.
  const proto = typeof globalThis.Storage === 'function'
    ? globalThis.Storage.prototype
    : MemoryStorage.prototype
  const instance = Object.create(proto) as Record<string | symbol, unknown>
  const methodNames = ['key', 'getItem', 'setItem', 'removeItem', 'clear'] as const
  memoryStorageBackings.set(instance, backing)

  // Ensure Storage.prototype delegates to our backing map when called on a
  // polyfilled instance while keeping native jsdom Storage behavior untouched.
  for (const name of methodNames) {
    const existing = proto[name]
    if (typeof existing !== 'function' || !(existing as { __lgMemoryPatched?: boolean }).__lgMemoryPatched) {
      const orig = existing
      const patched = function (this: object, ...args: unknown[]) {
        const map = this ? memoryStorageBackings.get(this) : undefined
        if (map instanceof Map) {
          switch (name) {
            case 'key': {
              const idx = Number(args[0])
              if (!Number.isFinite(idx) || idx < 0 || idx >= map.size) return null
              return Array.from(map.keys())[idx] ?? null
            }
            case 'getItem': {
              const k = String(args[0])
              return map.has(k) ? (map.get(k) ?? null) : null
            }
            case 'setItem': {
              map.set(String(args[0]), String(args[1]))
              return undefined
            }
            case 'removeItem': {
              map.delete(String(args[0]))
              return undefined
            }
            case 'clear': {
              map.clear()
              return undefined
            }
          }
        }
        return typeof orig === 'function' ? (orig as (...a: unknown[]) => unknown).apply(this, args) : undefined
      }
      ;(patched as { __lgMemoryPatched?: boolean }).__lgMemoryPatched = true
      Object.defineProperty(proto, name, {
        configurable: true,
        writable: true,
        value: patched,
      })
    }
  }

  const lengthDesc = Object.getOwnPropertyDescriptor(proto, 'length')
  if (!lengthDesc || !(lengthDesc.get as { __lgMemoryPatched?: boolean } | undefined)?.__lgMemoryPatched) {
    const origGet = lengthDesc?.get
    const patchedGet = function (this: object) {
      const map = this ? memoryStorageBackings.get(this) : undefined
      if (map instanceof Map) return map.size
      return origGet ? origGet.call(this) : 0
    }
    ;(patchedGet as { __lgMemoryPatched?: boolean }).__lgMemoryPatched = true
    Object.defineProperty(proto, 'length', {
      configurable: true,
      get: patchedGet,
    })
  }

  const proxy = new Proxy(instance, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target)) {
        return backing.get(prop)
      }
      return Reflect.get(target, prop, receiver)
    },
    set(target, prop, value, receiver) {
      if (typeof prop === 'string' && !(prop in proto)) {
        backing.set(prop, String(value))
        return true
      }
      return Reflect.set(target, prop, value, receiver)
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string' && backing.has(prop)) {
        backing.delete(prop)
        return true
      }
      return Reflect.deleteProperty(target, prop)
    },
    ownKeys() {
      return Array.from(backing.keys())
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === 'string' && backing.has(prop)) {
        return {
          enumerable: true,
          configurable: true,
          writable: true,
          value: backing.get(prop),
        }
      }
      return undefined
    },
    has(target, prop) {
      if (typeof prop === 'string' && backing.has(prop)) return true
      return Reflect.has(target, prop)
    },
  }) as unknown as Storage
  memoryStorageBackings.set(proxy, backing)
  return proxy
}

function ensureWebStoragePolyfill() {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    let current: unknown
    try {
      current = window[key]
    } catch {
      current = undefined
    }
    if (!hasUsableStorage(current)) {
      const storage = createMemoryStorage()
      Object.defineProperty(window, key, {
        configurable: true,
        writable: true,
        value: storage,
      })
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: storage,
      })
    }
  }
}

ensureWebStoragePolyfill()

import { authStore } from '@/api/auth-store'
import {
  clearAllSelectionExplanations,
  clearPendingSelectionExplanation,
} from '@/features/chat/selection-explanation'
import { applyLocale } from '@/lib/i18n'

Object.defineProperty(window.navigator, 'language', {
  configurable: true,
  value: 'zh-CN',
})
Object.defineProperty(window.navigator, 'languages', {
  configurable: true,
  value: ['zh-CN', 'zh'],
})
applyLocale()

afterEach(() => {
  cleanup()
  clearPendingSelectionExplanation()
  clearAllSelectionExplanations()
  authStore.clear()
  window.localStorage.clear()
  window.sessionStorage.clear()
  applyLocale()
  vi.restoreAllMocks()
})

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
})

class TestResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver = TestResizeObserver

/**
 * Minimal DOMMatrix for the motion/animation libraries used by the chat panel.
 * jsdom does not implement DOMMatrix; these chainable stubs keep transform
 * parsing from throwing in behavior tests.
 */
class TestDOMMatrix {
  a = 1
  b = 0
  c = 0
  d = 1
  e = 0
  f = 0
  m11 = 1
  m12 = 0
  m13 = 0
  m14 = 0
  m21 = 0
  m22 = 1
  m23 = 0
  m24 = 0
  m31 = 0
  m32 = 0
  m33 = 1
  m34 = 0
  m41 = 0
  m42 = 0
  m43 = 0
  m44 = 1
  is2D = true
  isIdentity = true

  static fromString(_source?: string): TestDOMMatrix {
    return new TestDOMMatrix()
  }
  static fromMatrix(_other?: unknown): TestDOMMatrix {
    return new TestDOMMatrix()
  }
  translate(): TestDOMMatrix {
    return this
  }
  translateX(): TestDOMMatrix {
    return this
  }
  translateY(): TestDOMMatrix {
    return this
  }
  scale(): TestDOMMatrix {
    return this
  }
  scale3d(): TestDOMMatrix {
    return this
  }
  rotate(): TestDOMMatrix {
    return this
  }
  rotateAxisAngle(): TestDOMMatrix {
    return this
  }
  multiply(): TestDOMMatrix {
    return this
  }
  multiplySelf(): TestDOMMatrix {
    return this
  }
  inverse(): TestDOMMatrix {
    return this
  }
  setMatrixValue(): TestDOMMatrix {
    return this
  }
  transformPoint(point: { x?: number; y?: number }) {
    return { x: point.x ?? 0, y: point.y ?? 0, z: 0, w: 1 }
  }
  toString(): string {
    return 'matrix(1, 0, 0, 1, 0, 0)'
  }
}

globalThis.DOMMatrix = TestDOMMatrix as unknown as typeof DOMMatrix
globalThis.DOMMatrixReadOnly = TestDOMMatrix as unknown as typeof DOMMatrixReadOnly

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  value: () => undefined,
})
