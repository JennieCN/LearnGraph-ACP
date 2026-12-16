import { act, renderHook } from '@testing-library/react'
import type { WheelEvent } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useConversationScrollController } from './use-conversation-scroll-controller'

const roots: HTMLElement[] = []
afterEach(() => roots.splice(0).forEach(root => root.remove()))
function setup(initialHeight = 2000) {
  const frames: FrameRequestCallback[] = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.push(callback); return frames.length })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  const flush = () => act(() => { for (let count = 0; frames.length && count < 20; count++) frames.shift()!(performance.now()) })
  let height = initialHeight
  const scroller = document.createElement('div')
  const content = document.createElement('div'); content.className = 'chat-messages-content'
  const message = document.createElement('div'); message.dataset.messageMountId = 'history'
  content.append(message); scroller.append(content); document.body.append(scroller); roots.push(scroller)
  Object.defineProperties(scroller, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => Math.max(height, Number.parseFloat(content.style.minHeight) || 0) },
  })
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400, width: 600 } as DOMRect)
  message.getBoundingClientRect = () => ({ top: 100, bottom: 200, height: 100, width: 600 } as DOMRect)
  const hook = renderHook(() => useConversationScrollController())
  act(() => { hook.result.current.scrollRef(scroller); hook.result.current.contentRef(content) })
  flush()
  return { hook, scroller, content, flush, grow: (amount: number) => { height += amount } }
}
describe('learner-controlled streaming viewport', () => {
  it.each([28, 460])('keeps the question at its send position from thinking through follow-ups (offset %s)', (offset) => {
    const { hook, scroller, content, flush, grow } = setup(600)
    const question = document.createElement('div')
    question.id = 'conversation-jump-temp-question'
    question.getBoundingClientRect = () => ({ top: offset - scroller.scrollTop } as DOMRect)
    const answer = document.createElement('div')
    answer.dataset.conversationAnswerAnchor = 'answer'
    answer.getBoundingClientRect = () => ({ top: offset + 160 - scroller.scrollTop, height: 100, width: 600 } as DOMRect)
    content.append(question, answer)
    act(() => hook.result.current.notifyUserTurnStarted('temp-question'))
    flush()
    const target = Math.max(0, offset - 60)
    expect(scroller.scrollTop).toBe(target)
    expect(hook.result.current.mode).toBe('ANSWER_ANCHORED')
    const questionTop = question.getBoundingClientRect().top

    act(() => hook.result.current.notifyCommittedAnswerStarted('answer'))
    for (const heightChange of [600, -900, 850]) {
      grow(heightChange)
      act(() => hook.result.current.notifyLayoutChanged())
      flush()
      expect(scroller.scrollTop).toBe(target)
      expect(question.getBoundingClientRect().top).toBe(questionTop)
    }
    expect(content.style.minHeight).toBe(`${target + 400}px`)
    expect(hook.result.current.isAtBottom).toBe(false)
    act(() => hook.result.current.returnToLatest())
    expect(content.style.minHeight).toBe('')
    expect(hook.result.current.mode).toBe('FOLLOW_ACTIVITY')
    expect(scroller.scrollTop).toBe(750)
  })
  it('never replaces manual reading with the first answer anchor', () => {
    const { hook, scroller, flush } = setup()
    act(() => { hook.result.current.handleWheel({ deltaY: -100 } as WheelEvent<HTMLDivElement>) })
    flush()
    scroller.scrollTop = 250
    act(() => hook.result.current.notifyCommittedAnswerStarted('new-answer'))
    flush()
    expect(hook.result.current.mode).toBe('MANUAL_READING')
    expect(hook.result.current.hasNewContent).toBe(true)
    expect(scroller.scrollTop).toBe(250)
  })
  it('resumes continuous bottom following only after an explicit return to latest', () => {
    const { hook, scroller, flush, grow } = setup()
    act(() => hook.result.current.handleWheel({ deltaY: -100 } as WheelEvent<HTMLDivElement>))
    act(() => hook.result.current.notifyCommittedAnswerStarted('answer'))
    act(() => hook.result.current.returnToLatest())
    flush()
    expect(hook.result.current.mode).toBe('FOLLOW_ACTIVITY')
    expect(scroller.scrollTop).toBe(1600)
    grow(300)
    act(() => hook.result.current.notifyLayoutChanged())
    flush()
    expect(scroller.scrollTop).toBe(1900)
    expect(hook.result.current.hasNewContent).toBe(false)
  })
  it('signals content appended below a manual anchor without moving the reader', () => {
    const { hook, scroller, flush, grow } = setup()
    act(() => hook.result.current.handleWheel({ deltaY: -100 } as WheelEvent<HTMLDivElement>))
    flush(); scroller.scrollTop = 300
    grow(200)
    act(() => hook.result.current.notifyLayoutChanged())
    flush()
    expect(hook.result.current.hasNewContent).toBe(true)
    expect(scroller.scrollTop).toBe(300)
  })
  it('memoizes the returned controller object and keeps scrollRef stable across state changes', () => {
    const { hook, flush } = setup()
    const firstController = hook.result.current
    const firstScrollRef = firstController.scrollRef

    // Re-rendering without scroll state changes returns the exact same object.
    hook.rerender()
    expect(hook.result.current).toBe(firstController)

    // Transitioning mode changes the memoized controller object, but scrollRef stays identical.
    act(() => { hook.result.current.handleWheel({ deltaY: -100 } as WheelEvent<HTMLDivElement>) })
    flush()
    expect(hook.result.current.mode).toBe('MANUAL_READING')
    expect(hook.result.current.scrollRef).toBe(firstScrollRef)
  })
  it('deduplicates adoptManualAnchor to one rAF and skips wheel re-entry in MANUAL_READING', () => {
    const { hook, scroller, flush } = setup()
    const rafSpy = vi.mocked(window.requestAnimationFrame)

    // Enter MANUAL_READING via upward wheel.
    rafSpy.mockClear()
    act(() => { hook.result.current.handleWheel({ deltaY: -80 } as WheelEvent<HTMLDivElement>) })
    expect(hook.result.current.mode).toBe('MANUAL_READING')
    expect(rafSpy).toHaveBeenCalledTimes(1)

    // Additional upward wheel ticks while already in MANUAL_READING must not schedule extra rAFs.
    act(() => {
      hook.result.current.handleWheel({ deltaY: -80 } as WheelEvent<HTMLDivElement>)
      hook.result.current.handleWheel({ deltaY: -80 } as WheelEvent<HTMLDivElement>)
    })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    flush()

    // Multiple scroll events within the same frame coalesce adoptManualAnchor into one rAF.
    rafSpy.mockClear()
    act(() => {
      scroller.scrollTop = 1200
      hook.result.current.handleScroll()
      scroller.scrollTop = 1100
      hook.result.current.handleScroll()
      scroller.scrollTop = 1000
      hook.result.current.handleScroll()
    })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    flush()
  })
})
