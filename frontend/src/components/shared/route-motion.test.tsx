import { useEffect } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, Outlet, RouterProvider, useParams } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  markEdgeBackGestureCompleted,
  markMobileBackNavigation,
} from "@/lib/mobile-shell";
import {
  clearPrimaryTabScrollCache,
  readPrimaryTabScrollTop,
  RouteMotion,
} from "./route-motion";

function fixture(path: string) {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Page() {
    const params = useParams();
    useEffect(() => {
      mounted();
      return () => {
        unmounted();
      };
    }, []);
    return (
      <div>
        <output>{Object.values(params).join(":")}</output>
        <input aria-label="页面草稿" defaultValue="未发送内容" />
      </div>
    );
  }
  const router = createMemoryRouter(
    [
      {
        path: "/w/:workspaceId",
        element: (
          <main className="workspace-main" data-testid="workspace-main">
            <RouteMotion>
              <Outlet />
            </RouteMotion>
          </main>
        ),
        children: [
          "chats",
          "graphs",
          "practice",
          "sources",
          "chat/:sessionId",
          "graphs/:graphId",
          "home",
        ].map((p) => ({ path: p, element: <Page /> })),
      },
    ],
    { initialEntries: [path] },
  );
  const view = render(<RouterProvider router={router} />);
  return { router, view, mounted, unmounted };
}

function mockPhone(isPhone: boolean) {
  return vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(max-width: 767px)" ? isPhone : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

afterEach(() => {
  clearPrimaryTabScrollCache();
  vi.restoreAllMocks();
});

describe("route motion lifecycle (desktop)", () => {
  it("preserves focus and skips entry for query-only navigation on a general page", async () => {
    const { router, mounted, unmounted } = fixture("/w/one/home");
    const input = screen.getByRole("textbox");
    input.focus();
    await act(async () => {
      await router.navigate("/w/one/home?tab=tasks");
    });
    expect(input).toHaveFocus();
    expect(input.closest(".workspace-route-motion")).not.toHaveAttribute("data-route-animate");
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
    await act(async () => {
      await router.navigate("/w/one/sources");
    });
    expect(screen.getByRole("textbox").closest(".workspace-route-motion")).toHaveAttribute(
      "data-route-animate",
      "true",
    );
  });

  it("keeps the live chat canvas mounted through promotion, query changes and session switches", async () => {
    const { router, mounted, unmounted } = fixture("/w/one/chat/new");
    const input = screen.getByRole("textbox");
    for (const path of [
      "/w/one/chat/saved",
      "/w/one/chat/saved?panel=files",
      "/w/one/chat/other",
    ]) {
      await act(async () => {
        await router.navigate(path);
      });
      expect(screen.getByRole("textbox")).toBe(input);
    }
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
  });

  it("preserves the graph for node and panel query changes, and remounts for a different graph", async () => {
    const { router, mounted } = fixture("/w/one/graphs/first");
    const input = screen.getByRole("textbox");
    await act(async () => {
      await router.navigate("/w/one/graphs/first?node=two&panel=plan");
    });
    expect(screen.getByRole("textbox")).toBe(input);
    expect(mounted).toHaveBeenCalledTimes(1);
    await act(async () => {
      await router.navigate("/w/one/graphs/second");
    });
    await waitFor(() => expect(screen.getByRole("textbox")).not.toBe(input));
    expect(input).not.toBeInTheDocument();
  });

  it("settles on the latest destination after rapid navigation and allows returning to chat", async () => {
    const { router } = fixture("/w/one/chat/first");
    await act(async () => {
      await router.navigate("/w/one/home");
      await router.navigate("/w/one/sources");
      await router.navigate("/w/one/graphs/second");
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("one:second"));
    await waitFor(() => expect(document.querySelectorAll(".workspace-route-motion")).toHaveLength(1));
    await act(async () => {
      await router.navigate("/w/one/chat/first");
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("one:first"));
    await waitFor(() => expect(document.querySelectorAll(".workspace-route-motion")).toHaveLength(1));
  });

  it("keeps the current page mounted when the OS motion preference changes", () => {
    let reduced = false;
    const listeners = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          media: query,
          get matches() {
            return reduced;
          },
          addEventListener: (_: string, cb: () => void) => {
            listeners.add(cb);
          },
          removeEventListener: (_: string, cb: () => void) => {
            listeners.delete(cb);
          },
        }) as unknown as MediaQueryList,
    );
    const { mounted } = fixture("/w/one/chat/first");
    const input = screen.getByRole("textbox");
    act(() => {
      reduced = true;
      listeners.forEach((listener) => listener());
    });
    expect(screen.getByRole("textbox")).toBe(input);
    expect(mounted).toHaveBeenCalledTimes(1);
  });
});

describe("route motion transitions (phone < 768px Paradigm A)", () => {
  it("uses 0ms instant switch between primary tabs and preserves/restores scrollTop", async () => {
    mockPhone(true);
    const { router } = fixture("/w/one/graphs");
    const main = screen.getByTestId("workspace-main");
    main.scrollTop = 420;
    main.dispatchEvent(new Event("scroll", { bubbles: false }));

    await act(async () => {
      await router.navigate("/w/one/practice");
    });
    const motionEl = screen.getByRole("textbox").closest(".workspace-route-motion")!;
    expect(motionEl).toHaveAttribute("data-route-transition", "tab");
    expect(motionEl).not.toHaveAttribute("data-route-animate");
    expect(readPrimaryTabScrollTop("/w/one/graphs")).toBe(420);

    main.scrollTop = 0;
    await act(async () => {
      await router.navigate("/w/one/graphs");
    });
    expect(main.scrollTop).toBe(420);
  });

  it("uses iOS horizontal push when entering secondary detail and pop on < Back button", async () => {
    mockPhone(true);
    const { router } = fixture("/w/one/chats");

    await act(async () => {
      await router.navigate("/w/one/chat/sess-1");
    });
    const pushEl = screen.getByRole("textbox").closest(".workspace-route-motion") as HTMLElement;
    expect(pushEl).toHaveAttribute("data-route-transition", "push");
    expect(pushEl).toHaveAttribute("data-route-animate", "true");

    // Finishing the push animation clears data-route-animate so iOS Safari
    // releases any compositing layer immediately.
    fireEvent.animationEnd(pushEl);
    expect(pushEl).not.toHaveAttribute("data-route-animate");
    expect(pushEl.style.willChange).toBe("auto");

    markMobileBackNavigation();
    await act(async () => {
      await router.navigate("/w/one/chats");
    });
    const popEl = screen.getByRole("textbox").closest(".workspace-route-motion")!;
    expect(popEl).toHaveAttribute("data-route-transition", "pop");
    expect(popEl).toHaveAttribute("data-route-animate", "true");
  });

  it("skips duplicate exit animation when edge-back gesture already completed", async () => {
    mockPhone(true);
    const { router } = fixture("/w/one/graphs/g-1");

    markEdgeBackGestureCompleted();
    await act(async () => {
      await router.navigate("/w/one/graphs");
    });
    const motionEl = screen.getByRole("textbox").closest(".workspace-route-motion")!;
    expect(motionEl).toHaveAttribute("data-route-transition", "none");
    expect(motionEl).not.toHaveAttribute("data-route-animate");
  });

  it("preserves and restores /sources scrollTop from .file-library-results instead of overflow-hidden .workspace-main", async () => {
    mockPhone(true);
    function SourcesPage() {
      return (
        <div className="file-library-results" data-testid="sources-results">
          <input aria-label="sources-draft" defaultValue="files" />
        </div>
      );
    }
    function SimplePage() {
      return <input aria-label="other-draft" defaultValue="other" />;
    }

    const router = createMemoryRouter(
      [
        {
          path: "/w/:workspaceId",
          element: (
            <main className="workspace-main" data-testid="workspace-main">
              <RouteMotion>
                <Outlet />
              </RouteMotion>
            </main>
          ),
          children: [
            { path: "sources", element: <SourcesPage /> },
            { path: "graphs", element: <SimplePage /> },
          ],
        },
      ],
      { initialEntries: ["/w/one/sources"] },
    );
    render(<RouterProvider router={router} />);

    const main = screen.getByTestId("workspace-main");
    const results = screen.getByTestId("sources-results");
    main.scrollTop = 0;
    results.scrollTop = 530;
    results.dispatchEvent(new Event("scroll", { bubbles: false }));

    await act(async () => {
      await router.navigate("/w/one/graphs");
    });
    expect(readPrimaryTabScrollTop("/w/one/sources")).toBe(530);

    await act(async () => {
      await router.navigate("/w/one/sources");
    });
    expect(screen.getByTestId("sources-results").scrollTop).toBe(530);
    expect(main.scrollTop).toBe(0);
  });

  it("keeps chat mounted without triggering route animation on ?mode=goal replace navigation", async () => {
    mockPhone(true);
    const { router, mounted, unmounted } = fixture("/w/one/chat/sess-goal");
    const input = screen.getByRole("textbox");

    await act(async () => {
      await router.navigate("/w/one/chat/sess-goal?mode=goal", { replace: true });
    });

    expect(screen.getByRole("textbox")).toBe(input);
    expect(input.closest(".workspace-route-motion")).not.toHaveAttribute("data-route-animate");
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
  });
});
