import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

import {
  clearInFlightStreamSnapshot,
  clampInFlightSnapshotText,
  computeLazyMessageMountPolicy,
  DESKTOP_EAGER_MOUNT_WINDOW,
  DESKTOP_HISTORY_COLLAPSE_THRESHOLD,
  extractInFlightAssistantText,
  FOREGROUND_RESUME_COOLDOWN_MS,
  IN_FLIGHT_STREAM_SNAPSHOT_MAX_BYTES,
  IN_FLIGHT_STREAM_SNAPSHOT_PREFIX,
  IN_FLIGHT_STREAM_SNAPSHOT_TTL_MS,
  LazyMessageMount,
  MOBILE_EAGER_MOUNT_WINDOW,
  MOBILE_HISTORY_COLLAPSE_THRESHOLD,
  readInFlightStreamSnapshot,
  resolveHistoryCollapseThreshold,
  shouldHoldStreamWakeLock,
  shouldShowInFlightStreamPreview,
  shouldThrottleForegroundResume,
  writeInFlightStreamSnapshot,
} from "@/features/chat/chat-pages";
import { useStreamWakeLock } from "@/features/chat/use-stream-wake-lock";
import { ChatGoalPanel } from "@/features/chat/chat-goal-panel";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TriggerCountdown } from "@/features/schedules/schedule-fields";
import {
  ManagedAgentControls,
  ManagedChildSessionControls,
} from "@/features/voice/managed-agent-controls";
import { ManagedSessionTasks } from "@/features/voice/managed-session-tasks";
import type { Message } from "@/types/sessions";
import type { ChatGoal } from "@/api/goals";
import type { ScheduledTask } from "@/types/schedules";

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  apiClient: apiMocks,
  ApiError: class extends Error {
    status = 500;
  },
}));

vi.mock("@/api/auth-store", () => ({
  authStore: {
    getWorkspaceId: () => "ws-test",
    getSession: () => null,
  },
}));

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    session_id: "sess-1",
    role: "assistant",
    content: "",
    status: "completed",
    created_at: "2026-12-17T00:00:00Z",
    parts: [],
    ...overrides,
  } as Message;
}

function wrapQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>
  );
}

describe("Track B: P1-1 wake lock covers submitted + streaming", () => {
  const originalMatchMedia = window.matchMedia;
  const originalWakeLock = (navigator as Navigator & { wakeLock?: unknown }).wakeLock;

  beforeEach(() => {
    setDocumentHidden(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(max-width: 1023px)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    setDocumentHidden(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: originalWakeLock,
    });
    vi.restoreAllMocks();
  });

  it("holds wake lock for both submitted and streaming statuses and releases on ready/error", async () => {
    expect(shouldHoldStreamWakeLock("submitted")).toBe(true);
    expect(shouldHoldStreamWakeLock("streaming")).toBe(true);
    expect(shouldHoldStreamWakeLock("ready")).toBe(false);
    expect(shouldHoldStreamWakeLock("error")).toBe(false);

    const release = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({
      released: false,
      release,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    function Harness({ status }: { status: "ready" | "submitted" | "streaming" | "error" }) {
      useStreamWakeLock(shouldHoldStreamWakeLock(status));
      return null;
    }

    const { rerender } = render(<Harness status="submitted" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();

    // Transitioning submitted -> streaming keeps the existing wake lock without releasing.
    rerender(<Harness status="streaming" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();

    // Transitioning to ready releases immediately.
    rerender(<Harness status="ready" />);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("Track B: P1-2 foreground resume cooldown deduplication", () => {
  it("coalesces duplicate visibilitychange + pageshow triggers within 2s for the same session", () => {
    const last = { key: "ws-1:sess-1", at: 10_000 };
    expect(
      shouldThrottleForegroundResume(last, "ws-1:sess-1", 10_500),
    ).toBe(true);
    expect(
      shouldThrottleForegroundResume(
        last,
        "ws-1:sess-1",
        10_000 + FOREGROUND_RESUME_COOLDOWN_MS - 1,
      ),
    ).toBe(true);
    expect(
      shouldThrottleForegroundResume(
        last,
        "ws-1:sess-1",
        10_000 + FOREGROUND_RESUME_COOLDOWN_MS,
      ),
    ).toBe(false);
    // Switching session bypasses the previous session's cooldown.
    expect(
      shouldThrottleForegroundResume(last, "ws-1:sess-2", 10_100),
    ).toBe(false);
  });
});

describe("Track B: P1-5 mobile hot-mount window, history collapse threshold, and background DOM trim", () => {
  it("tightens collapse threshold to 40 on mobile and keeps 120 on desktop", () => {
    expect(MOBILE_HISTORY_COLLAPSE_THRESHOLD).toBe(40);
    expect(DESKTOP_HISTORY_COLLAPSE_THRESHOLD).toBe(120);
    expect(resolveHistoryCollapseThreshold(true)).toBe(40);
    expect(resolveHistoryCollapseThreshold(false)).toBe(120);
  });

  it("tightens eagerMount window to latest 6 rows on mobile while keeping in-flight messages eager", () => {
    expect(MOBILE_EAGER_MOUNT_WINDOW).toBe(6);
    expect(DESKTOP_EAGER_MOUNT_WINDOW).toBe(16);

    const total = 20;
    // Row 13 is 7th from end: lazy on phone, eager on desktop.
    const phoneOlder = computeLazyMessageMountPolicy({
      isPhoneViewport: true,
      isDocumentHidden: false,
      messageIndex: 13,
      totalVisibleRows: total,
      role: "assistant",
      isMessageInFlight: false,
      hasActiveVoiceTask: false,
      isEditing: false,
    });
    expect(phoneOlder.eagerMount).toBe(false);
    expect(phoneOlder.backgroundTrimmed).toBe(false);

    const desktopSame = computeLazyMessageMountPolicy({
      isPhoneViewport: false,
      isDocumentHidden: false,
      messageIndex: 13,
      totalVisibleRows: total,
      role: "assistant",
      isMessageInFlight: false,
      hasActiveVoiceTask: false,
      isEditing: false,
    });
    expect(desktopSame.eagerMount).toBe(true);

    // Row 14 is 6th from end: eager on phone.
    const phoneHotTail = computeLazyMessageMountPolicy({
      isPhoneViewport: true,
      isDocumentHidden: false,
      messageIndex: 14,
      totalVisibleRows: total,
      role: "assistant",
      isMessageInFlight: false,
      hasActiveVoiceTask: false,
      isEditing: false,
    });
    expect(phoneHotTail.eagerMount).toBe(true);

    // Older in-flight message remains eager and never background-trimmed.
    const phoneInFlight = computeLazyMessageMountPolicy({
      isPhoneViewport: true,
      isDocumentHidden: true,
      messageIndex: 2,
      totalVisibleRows: total,
      role: "assistant",
      isMessageInFlight: true,
      hasActiveVoiceTask: false,
      isEditing: false,
    });
    expect(phoneInFlight.eagerMount).toBe(true);
    expect(phoneInFlight.backgroundTrimmed).toBe(false);
  });

  it("keeps <= 40 rows untrimmed on hidden phone (0px hot-switch drift) and for > 40 rows only trims strictly below readingAnchorRowIndex outside last 2", () => {
    // Normal conversation (<= 40 rows): never backgroundTrimmed so app switch produces 0px drift.
    expect(
      computeLazyMessageMountPolicy({
        isPhoneViewport: true,
        isDocumentHidden: true,
        messageIndex: 7,
        totalVisibleRows: 10,
        role: "assistant",
        isMessageInFlight: false,
        hasActiveVoiceTask: false,
        isEditing: false,
      }).backgroundTrimmed,
    ).toBe(false);

    // Very long conversation (> 40 rows) with readingAnchorRowIndex = 20:
    const total = 45;
    // Row above or at reading anchor (index 10, 20) -> NEVER trimmed (prevents upward reflow).
    for (const idx of [10, 20]) {
      expect(
        computeLazyMessageMountPolicy({
          isPhoneViewport: true,
          isDocumentHidden: true,
          messageIndex: idx,
          totalVisibleRows: total,
          role: "assistant",
          isMessageInFlight: false,
          hasActiveVoiceTask: false,
          isEditing: false,
          readingAnchorRowIndex: 20,
        }).backgroundTrimmed,
      ).toBe(false);
    }

    // Row strictly below reading anchor & outside ±2 & outside last 2 (index 30) -> trimmed
    expect(
      computeLazyMessageMountPolicy({
        isPhoneViewport: true,
        isDocumentHidden: true,
        messageIndex: 30,
        totalVisibleRows: total,
        role: "assistant",
        isMessageInFlight: false,
        hasActiveVoiceTask: false,
        isEditing: false,
        readingAnchorRowIndex: 20,
      }).backgroundTrimmed,
    ).toBe(true);

    // Index 43 & 44 (last 2) -> preserved
    for (const idx of [43, 44]) {
      expect(
        computeLazyMessageMountPolicy({
          isPhoneViewport: true,
          isDocumentHidden: true,
          messageIndex: idx,
          totalVisibleRows: total,
          role: "assistant",
          isMessageInFlight: false,
          hasActiveVoiceTask: false,
          isEditing: false,
          readingAnchorRowIndex: 20,
        }).backgroundTrimmed,
      ).toBe(false);
    }

    // Desktop hidden -> never trimmed
    expect(
      computeLazyMessageMountPolicy({
        isPhoneViewport: false,
        isDocumentHidden: true,
        messageIndex: 30,
        totalVisibleRows: total,
        role: "assistant",
        isMessageInFlight: false,
        hasActiveVoiceTask: false,
        isEditing: false,
      }).backgroundTrimmed,
    ).toBe(false);

    // Phone hidden + near reading anchor (±2) -> stays eagerMounted and NEVER backgroundTrimmed
    const nearAnchor = computeLazyMessageMountPolicy({
      isPhoneViewport: true,
      isDocumentHidden: true,
      messageIndex: 22,
      totalVisibleRows: total,
      role: "assistant",
      isMessageInFlight: false,
      hasActiveVoiceTask: false,
      isEditing: false,
      isNearReadingAnchor: true,
      readingAnchorRowIndex: 20,
    });
    expect(nearAnchor.eagerMount).toBe(true);
    expect(nearAnchor.backgroundTrimmed).toBe(false);
  });

  it("LazyMessageMount preserves measured placeholder height while backgroundTrimmed and restores immediately on visible", () => {
    const { container, rerender } = render(
      <LazyMessageMount backgroundTrimmed={false} eager messageId="m-heavy" minHeight={140}>
        <div data-testid="heavy-body">Heavy markdown content</div>
      </LazyMessageMount>,
    );

    const host = container.querySelector('[data-message-mount-id="m-heavy"]') as HTMLElement;
    expect(host).not.toBeNull();
    expect(screen.getByTestId("heavy-body")).toBeInTheDocument();

    // Simulate measured rendered height before going to background.
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
      width: 360,
      height: 486,
      top: 0,
      left: 0,
      right: 360,
      bottom: 486,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    rerender(
      <LazyMessageMount backgroundTrimmed eager messageId="m-heavy" minHeight={140}>
        <div data-testid="heavy-body">Heavy markdown content</div>
      </LazyMessageMount>,
    );

    expect(screen.queryByTestId("heavy-body")).not.toBeInTheDocument();
    expect(host).toHaveAttribute("data-background-trimmed", "true");
    expect(host.style.minHeight).toBe("486px");

    // Returning to foreground restores content immediately.
    rerender(
      <LazyMessageMount backgroundTrimmed={false} eager messageId="m-heavy" minHeight={140}>
        <div data-testid="heavy-body">Heavy markdown content</div>
      </LazyMessageMount>,
    );

    expect(screen.getByTestId("heavy-body")).toBeInTheDocument();
    expect(host).not.toHaveAttribute("data-background-trimmed");
    expect(host.style.minHeight).toBe("");
  });
});

describe("Track B: P2-2 inFlight 32KB streaming snapshot persistence, cold-start restore, and TTL cleanup", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("writes snapshot clamped strictly to 32KB (ASCII & multibyte UTF-8) and reads it back", () => {
    const hugeAscii = "a".repeat(50_000);
    const asciiSnap = writeInFlightStreamSnapshot({
      sessionId: "s-ascii",
      runId: "run-1",
      text: hugeAscii,
      updatedAt: 1_000_000,
    });
    expect(asciiSnap).not.toBeNull();
    expect(asciiSnap!.text.length).toBe(IN_FLIGHT_STREAM_SNAPSHOT_MAX_BYTES);

    const hugeCjk = "学".repeat(20_000); // 60,000 UTF-8 bytes
    const clampedCjk = clampInFlightSnapshotText(hugeCjk);
    expect(new TextEncoder().encode(clampedCjk).length).toBeLessThanOrEqual(
      IN_FLIGHT_STREAM_SNAPSHOT_MAX_BYTES,
    );

    const saved = writeInFlightStreamSnapshot({
      sessionId: "s-cjk",
      runId: "run-2",
      text: hugeCjk,
      updatedAt: 1_000_000,
    });
    expect(saved).not.toBeNull();
    const restored = readInFlightStreamSnapshot("s-cjk", 1_000_500);
    expect(restored?.sessionId).toBe("s-cjk");
    expect(restored?.runId).toBe("run-2");
    expect(new TextEncoder().encode(restored!.text).length).toBeLessThanOrEqual(
      IN_FLIGHT_STREAM_SNAPSHOT_MAX_BYTES,
    );
  });

  it("expires and removes snapshots older than 15 minutes TTL, and supports explicit clear", () => {
    writeInFlightStreamSnapshot({
      sessionId: "s-ttl",
      runId: "run-ttl",
      text: "partial answer...",
      updatedAt: 100_000,
    });

    // Valid right before TTL expiry
    expect(
      readInFlightStreamSnapshot(
        "s-ttl",
        100_000 + IN_FLIGHT_STREAM_SNAPSHOT_TTL_MS,
      )?.text,
    ).toBe("partial answer...");

    // Expired past TTL -> returns null and cleans localStorage key
    expect(
      readInFlightStreamSnapshot(
        "s-ttl",
        100_000 + IN_FLIGHT_STREAM_SNAPSHOT_TTL_MS + 1,
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(`${IN_FLIGHT_STREAM_SNAPSHOT_PREFIX}s-ttl`),
    ).toBeNull();

    // Explicit cleanup on stream finish
    writeInFlightStreamSnapshot({
      sessionId: "s-clear",
      runId: "run-clear",
      text: "live chunk",
      updatedAt: 200_000,
    });
    clearInFlightStreamSnapshot("s-clear");
    expect(readInFlightStreamSnapshot("s-clear", 200_100)).toBeNull();
  });

  it("shows cold-start preview until real snapshot/SSE catches up, preventing flash-back to stale cache", () => {
    const snapshot = {
      sessionId: "sess-1",
      runId: "msg-live",
      updatedAt: 500_000,
      text: "半截生成中的答案...",
    };

    // Cold start: no messages yet, network not synced -> show preview
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [],
        historySyncedAfterMount: false,
      }),
    ).toBe(true);

    // Hydrated stale cache from React Query (older completed turn only, network still fetching) -> keep preview
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [makeMessage({ id: "msg-old", status: "completed", content: "old" })],
        historySyncedAfterMount: false,
      }),
    ).toBe(true);

    // Server returned empty streaming shell before first SSE delta arrives -> keep preview
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [makeMessage({ id: "msg-live", status: "streaming", content: "" })],
        historySyncedAfterMount: true,
      }),
    ).toBe(true);

    // Real SSE/snapshot text arrives on matched message -> hide preview seamlessly
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [
          makeMessage({
            id: "msg-live",
            status: "streaming",
            content: "半截生成中的答案...继续输出",
          }),
        ],
        historySyncedAfterMount: true,
      }),
    ).toBe(false);

    // Matched message already completed on server -> hide preview
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [
          makeMessage({
            id: "msg-live",
            status: "completed",
            content: "完整最终回答",
          }),
        ],
        historySyncedAfterMount: true,
      }),
    ).toBe(false);

    // Network synced with no in-flight message -> hide preview
    expect(
      shouldShowInFlightStreamPreview({
        snapshot,
        sessionId: "sess-1",
        messages: [makeMessage({ id: "msg-other", status: "completed", content: "done" })],
        historySyncedAfterMount: true,
      }),
    ).toBe(false);

    // extractInFlightAssistantText prefers text parts and falls back to content
    expect(
      extractInFlightAssistantText(
        makeMessage({
          content: "fallback",
          parts: [
            { id: "p1", type: "text", status: "streaming", content: "part-1 " },
            { id: "p2", type: "text", status: "streaming", content: "part-2" },
          ],
        }),
      ),
    ).toBe("part-1 part-2");
  });
});

describe("Track B: P1-2 background timers pause while document.hidden and resume on visible", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
    setDocumentHidden(false);
    apiMocks.get.mockReset();
    apiMocks.post.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    setDocumentHidden(false);
    vi.restoreAllMocks();
  });

  it("ThinkingChain pauses its 1s stopwatch interval when hidden and catches up immediately on visible", () => {
    const clearSpy = vi.spyOn(window, "clearInterval");
    const setSpy = vi.spyOn(window, "setInterval");

    const { unmount } = render(
      wrapQuery(
        <ThinkingChain
          chainParts={[
            {
              id: "r1",
              type: "reasoning_content",
              status: "streaming",
              content: "思考中...",
            },
          ]}
          messageStatus="streaming"
          startedAt="2026-12-17T00:00:00Z"
          toolCallCount={0}
        />,
      ),
    );

    expect(setSpy).toHaveBeenCalledTimes(1);

    // Hide document -> interval must be cleared
    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Advance 5 seconds in background -> no new interval created
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Return to foreground -> immediate sync + interval restarted
    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(setSpy).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("ChatGoalPanel pauses its 1s elapsed timer while hidden and resumes on visible", () => {
    const setSpy = vi.spyOn(window, "setInterval");
    const clearSpy = vi.spyOn(window, "clearInterval");

    const goal = {
      id: "goal-1",
      session_id: "sess-1",
      status: "running",
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
      summary: "Executing",
    } as unknown as ChatGoal;

    const { unmount } = render(
      wrapQuery(
        <ChatGoalPanel
          goal={goal}
          readOnly={false}
          sessionId="sess-1"
          workspaceId="ws-test"
        />,
      ),
    );
    expect(setSpy).toHaveBeenCalledTimes(1);

    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(setSpy).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("TriggerCountdown skips interval for paused tasks and pauses active countdown when hidden", () => {
    const setSpy = vi.spyOn(window, "setInterval");
    const clearSpy = vi.spyOn(window, "clearInterval");

    const pausedTask = {
      id: "t-paused",
      enabled: false,
      trigger_type: "time",
      next_run_at: "2026-12-17T00:05:00Z",
      remaining_executions: 5,
    } as unknown as ScheduledTask;

    const { rerender, unmount } = render(<TriggerCountdown task={pausedTask} />);
    expect(setSpy).not.toHaveBeenCalled();

    const activeTask = {
      ...pausedTask,
      id: "t-active",
      enabled: true,
    } as ScheduledTask;

    rerender(<TriggerCountdown task={activeTask} />);
    expect(setSpy).toHaveBeenCalledTimes(1);

    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(setSpy).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("ManagedSessionTasks and ManagedAgentControls stop polling when hidden and refresh immediately when visible", async () => {
    apiMocks.get.mockResolvedValue({ tasks: [], status: "RUNNING", spec_json: {} });

    const { unmount: unmountTasks } = render(
      wrapQuery(<ManagedSessionTasks sessionId="parent-1" />),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.get).toHaveBeenCalledTimes(1);

    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    // Zero background polls during 10s hidden window.
    expect(apiMocks.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(apiMocks.get).toHaveBeenCalledTimes(2);
    unmountTasks();

    apiMocks.get.mockClear();
    const { unmount: unmountChild } = render(
      wrapQuery(<ManagedChildSessionControls parentId="parent-1" sessionId="child-1" />),
    );
    const { unmount: unmountAgent } = render(
      wrapQuery(<ManagedAgentControls active taskId="task-1" />),
    );
    expect(apiMocks.get).toHaveBeenCalledTimes(2);

    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(apiMocks.get).toHaveBeenCalledTimes(2);

    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(apiMocks.get).toHaveBeenCalledTimes(4);
    unmountChild();
    unmountAgent();
  });
});
