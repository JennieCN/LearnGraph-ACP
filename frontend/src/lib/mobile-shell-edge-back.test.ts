import { describe, expect, it } from 'vitest'
import { isSecondaryDetailRoute, resolveDetailParentRoute } from './mobile-shell'

describe('mobile-shell secondary detail edge-back routing', () => {
  it('identifies secondary detail routes accurately', () => {
    expect(isSecondaryDetailRoute('/w/ws-1/documents/doc-42')).toBe(true)
    expect(isSecondaryDetailRoute('/w/ws-1/graphs/graph-9')).toBe(true)
    expect(isSecondaryDetailRoute('/w/ws-1/practice/session/ps-3')).toBe(true)

    expect(isSecondaryDetailRoute('/w/ws-1/chat/new')).toBe(false)
    expect(isSecondaryDetailRoute('/w/ws-1/chat/sess-1')).toBe(false)
    expect(isSecondaryDetailRoute('/w/ws-1/graphs')).toBe(false)
    expect(isSecondaryDetailRoute('/w/ws-1/practice')).toBe(false)
    expect(isSecondaryDetailRoute('/w/ws-1/sources')).toBe(false)
  })

  it('resolves parent list fallback routes for secondary detail views', () => {
    expect(resolveDetailParentRoute('ws-1', '/w/ws-1/documents/doc-42')).toBe('/w/ws-1/sources')
    expect(resolveDetailParentRoute('ws-1', '/w/ws-1/graphs/graph-9')).toBe('/w/ws-1/graphs')
    expect(resolveDetailParentRoute('ws-1', '/w/ws-1/practice/session/ps-3')).toBe('/w/ws-1/practice')
  })
})
