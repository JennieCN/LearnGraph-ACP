import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationReplyOutline } from "./conversation-reply-outline";
import { MessageReading } from "./message-reading";

const rect = (top: number, height: number) => new DOMRect(0, top, 600, height);

function Chat({ extra = false }: { extra?: boolean }) {
  return <main className="workspace-main">
    <div className="workspace-topbar" data-testid="toolbar" />
    <div className="chat-canvas-page">
      <ConversationReplyOutline sessionId="example" />
      <div data-conversation-scroll data-testid="scroll">
        <div className="chat-messages-content">
          {["甲", "乙", "短回复"].map((name, index) => <div key={name} data-message-mount-id={name} data-testid={name}>
            <MessageReading managedOutline>
              <div className="message-text-block">
                {index < 2 ? [1, 2, 3, ...(extra && index === 0 ? [4] : [])].map(number =>
                  <h2 key={number}>{name}第 {number} 节</h2>) : <p>{name}</p>}
              </div>
            </MessageReading>
          </div>)}
        </div>
      </div>
      <div className="chat-composer-dock" data-testid="composer" />
    </div>
  </main>;
}

afterEach(() => vi.restoreAllMocks());

describe("ConversationReplyOutline", () => {
  it("bounds scrolling reads and skips heading clones for streamed prose", async () => {
    let rowReads = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-message-mount-id")) {
        rowReads++;
        return rect(Number(this.dataset.messageMountId) * 200 - 20_000, 190);
      }
      return rect(0, 600);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const clone = vi.spyOn(HTMLElement.prototype, "cloneNode");
    render(<div><ConversationReplyOutline sessionId="long" /><div data-conversation-scroll data-testid="scroll">
      <div className="chat-messages-content">
        {Array.from({ length: 200 }, (_, i) => <div data-message-mount-id={i} key={i}>
          <MessageReading managedOutline><div className="message-text-block">
            <h2>First {i}</h2><h2>Second {i}</h2><h2>Third {i}</h2>
            {i === 100 && <p data-testid="prose">Initial prose</p>}
          </div></MessageReading>
        </div>)}
      </div>
    </div></div>);
    fireEvent.click(screen.getByRole("button", { name: "目录" }));
    const outline = within(screen.getByRole("navigation", { name: "回复目录" }));
    expect(outline.getByRole("button", { name: "First 100" })).toBeVisible();

    await act(async () => {
      screen.getByTestId("prose").textContent = "More prose streamed";
      fireEvent.scroll(screen.getByTestId("scroll"));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(rowReads).toBeLessThan(50);
    expect(clone).toHaveBeenCalledTimes(3);

    await act(async () => {
      screen.getByRole("heading", { name: "First 100", exact: true }).textContent = "Changed chapter";
    });
    expect(await outline.findByRole("button", { name: "Changed chapter" })).toBeVisible();
  });

  it("keeps one stationary outline as chapters stream, selects the reading row with hysteresis, and hides on a short reply", async () => {
    let position = 0;
    let toolbarHeight = 36;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      switch (this.dataset.testid) {
        case "scroll": return rect(0, 610);
        case "toolbar": return rect(0, toolbarHeight);
        case "composer": return rect(540, 70);
        case "甲": return rect(10 - position, 390);
        case "乙": return rect(428 - position, 432);
        case "短回复": return rect(888 - position, 60);
      }
      if (this.tagName === "H2") {
        const first = this.textContent?.startsWith("甲");
        const chapter = Number(this.textContent?.match(/\d/)?.[0]);
        return rect((first ? 26 : 444) + 100 * (chapter - 1) - position, 30);
      }
      return rect(0, 610);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-conversation-scroll") ? 610 : 0;
    });
    const { rerender } = render(<Chat />);
    const scroll = screen.getByTestId("scroll");
    Object.defineProperty(scroll, "scrollTop", { get: () => position });
    const trigger = screen.getByRole("button", { name: "目录" });
    expect(scroll).not.toContainElement(trigger);
    expect(trigger.closest(".conversation-reply-outline")).toHaveStyle("--outline-toolbar-bottom: 36px");
    fireEvent.click(trigger);
    const nav = within(screen.getByRole("navigation", { name: "回复目录" }));
    expect(nav.getAllByRole("listitem")).toHaveLength(3);
    expect(nav.getByRole("button", { name: "甲第 1 节" })).toHaveAttribute("aria-current", "location");

    rerender(<Chat extra />);
    expect(await nav.findByRole("button", { name: "甲第 4 节" })).toBeVisible();
    expect(screen.getByRole("button", { name: "目录" })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    position = 40;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(nav.getByRole("button", { name: "甲第 2 节" })).toHaveAttribute("aria-current", "location"));
    position = 309; // The reading line has crossed the gap midpoint by only 3px.
    toolbarHeight = 40;
    fireEvent.resize(window);
    await waitFor(() => expect(trigger.closest(".conversation-reply-outline")).toHaveStyle("--outline-toolbar-bottom: 40px"));
    expect(nav.getByRole("button", { name: "甲第 4 节" })).toBeVisible();
    position = 340;
    fireEvent.scroll(scroll);
    expect(await nav.findByRole("button", { name: "乙第 1 节" })).toHaveAttribute("aria-current", "location");
    expect(screen.getByRole("button", { name: "目录" })).toBe(trigger);

    const scrollTo = vi.fn();
    Object.defineProperty(scroll, "scrollTo", { value: scrollTo });
    fireEvent.click(nav.getByRole("button", { name: "乙第 2 节" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 440, behavior: "smooth" });
    expect(screen.getByRole("heading", { name: "乙第 2 节" })).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    position = 820;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(screen.queryByRole("button", { name: "目录" })).not.toBeInTheDocument());
    position = 200;
    fireEvent.scroll(scroll);
    expect(await screen.findByRole("button", { name: "目录" })).toBe(trigger);
  });

  it("never writes CSS custom properties during scroll and skips sub-0.5px resize writes", async () => {
    let position = 0;
    let toolbarHeight = 36;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      switch (this.dataset.testid) {
        case "scroll": return rect(0, 610);
        case "toolbar": return rect(0, toolbarHeight);
        case "composer": return rect(540, 70);
        case "甲": return rect(10 - position, 390);
        case "乙": return rect(428 - position, 432);
        case "短回复": return rect(888 - position, 60);
      }
      if (this.tagName === "H2") {
        const first = this.textContent?.startsWith("甲");
        const chapter = Number(this.textContent?.match(/\d/)?.[0]);
        return rect((first ? 26 : 444) + 100 * (chapter - 1) - position, 30);
      }
      return rect(0, 610);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-conversation-scroll") ? 610 : 0;
    });
    const setPropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    render(<Chat />);
    const scroll = screen.getByTestId("scroll");
    Object.defineProperty(scroll, "scrollTop", { get: () => position });

    // Initial mount sets both CSS vars once.
    setPropertySpy.mockClear();

    // Scroll frames must be pure reads: zero setProperty calls.
    await act(async () => {
      position = 80;
      fireEvent.scroll(scroll);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      position = 360;
      fireEvent.scroll(scroll);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(setPropertySpy).not.toHaveBeenCalled();

    // Sub-0.5px resize delta is ignored.
    await act(async () => {
      toolbarHeight = 36.3;
      fireEvent.resize(window);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(setPropertySpy).not.toHaveBeenCalled();

    // Meaningful resize (> 0.5px) updates the CSS custom properties.
    await act(async () => {
      toolbarHeight = 44;
      fireEvent.resize(window);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(setPropertySpy).toHaveBeenCalledWith("--outline-toolbar-bottom", "44px");
  });

  it("replaces floating outline with a topbar icon button and MobileBottomSheet on phone viewports (< 768px)", async () => {
    const originalMatchMedia = window.matchMedia;
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("767px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );

    let position = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      switch (this.dataset.testid) {
        case "scroll": return rect(0, 610);
        case "toolbar": return rect(0, 44);
        case "composer": return rect(540, 56);
        case "甲": return rect(10 - position, 390);
        case "短回复": return rect(440 - position, 60);
      }
      if (this.tagName === "H2") {
        const chapter = Number(this.textContent?.match(/\d/)?.[0]);
        return rect(26 + 100 * (chapter - 1) - position, 30);
      }
      return rect(0, 610);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-conversation-scroll") ? 610 : 0;
    });

    try {
      render(
        <main className="workspace-main">
          <header className="workspace-topbar" data-testid="toolbar">
            <div className="workspace-topbar__actions" data-testid="topbar-actions" />
          </header>
          <div className="chat-canvas-page">
            <ConversationReplyOutline sessionId="phone-outline" />
            <div data-conversation-scroll data-testid="scroll">
              <div className="chat-messages-content">
                <div data-message-mount-id="甲" data-testid="甲">
                  <MessageReading managedOutline>
                    <div className="message-text-block">
                      <h2>甲第 1 节</h2>
                      <h2>甲第 2 节</h2>
                      <h2>甲第 3 节</h2>
                    </div>
                  </MessageReading>
                </div>
                <div data-message-mount-id="短回复" data-testid="短回复">
                  <MessageReading managedOutline>
                    <div className="message-text-block">
                      <p>短回复</p>
                    </div>
                  </MessageReading>
                </div>
              </div>
            </div>
            <div className="chat-composer-dock" data-testid="composer" />
          </div>
        </main>,
      );

      const scroll = screen.getByTestId("scroll");
      const scrollTo = vi.fn();
      Object.defineProperty(scroll, "scrollTop", { get: () => position });
      Object.defineProperty(scroll, "scrollTo", { value: scrollTo });

      // Floating `目录` button must not be rendered on phone.
      expect(screen.queryByRole("button", { name: "目录" })).not.toBeInTheDocument();

      // Topbar right actions receives the minimal icon trigger via portal.
      const topbarActions = screen.getByTestId("topbar-actions");
      const outlineTrigger = await within(topbarActions).findByRole("button", { name: "回复目录" });
      expect(outlineTrigger).toBeVisible();

      // Tapping the topbar trigger opens MobileBottomSheet with headings.
      fireEvent.click(outlineTrigger);
      const sheet = await screen.findByRole("dialog", { name: "回复目录" });
      expect(within(sheet).getByRole("button", { name: "甲第 1 节" })).toHaveAttribute("aria-current", "location");

      // Tapping a heading jumps and closes the sheet.
      fireEvent.click(within(sheet).getByRole("button", { name: "甲第 2 节" }));
      expect(scrollTo).toHaveBeenCalled();
      expect(screen.queryByRole("dialog", { name: "回复目录" })).not.toBeInTheDocument();

      // Scrolling to a short reply hides the topbar outline button.
      position = 420;
      fireEvent.scroll(scroll);
      await waitFor(() => {
        expect(within(topbarActions).queryByRole("button", { name: "回复目录" })).not.toBeInTheDocument();
      });
    } finally {
      vi.stubGlobal("matchMedia", originalMatchMedia);
    }
  });

  it("skips per-heading rect measurements during phone scroll while the outline sheet is closed", async () => {
    const originalMatchMedia = window.matchMedia;
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("767px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );

    let position = 0;
    let headingRectReads = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      switch (this.dataset.testid) {
        case "scroll": return rect(0, 610);
        case "toolbar": return rect(0, 44);
        case "composer": return rect(540, 56);
        case "甲": return rect(10 - position, 500);
      }
      if (this.tagName === "H2") {
        headingRectReads += 1;
        const chapter = Number(this.textContent?.match(/\d/)?.[0]);
        return rect(26 + 100 * (chapter - 1) - position, 30);
      }
      return rect(0, 610);
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-conversation-scroll") ? 610 : 0;
    });

    try {
      render(
        <main className="workspace-main">
          <header className="workspace-topbar" data-testid="toolbar">
            <div className="workspace-topbar__actions" data-testid="topbar-actions" />
          </header>
          <div className="chat-canvas-page">
            <ConversationReplyOutline sessionId="phone-scroll-perf" />
            <div data-conversation-scroll data-testid="scroll">
              <div className="chat-messages-content">
                <div data-message-mount-id="甲" data-testid="甲">
                  <MessageReading managedOutline>
                    <div className="message-text-block">
                      <h2>甲第 1 节</h2>
                      <h2>甲第 2 节</h2>
                      <h2>甲第 3 节</h2>
                    </div>
                  </MessageReading>
                </div>
              </div>
            </div>
            <div className="chat-composer-dock" data-testid="composer" />
          </div>
        </main>,
      );

      const scroll = screen.getByTestId("scroll");
      Object.defineProperty(scroll, "scrollTop", { get: () => position });
      const topbarActions = screen.getByTestId("topbar-actions");
      const outlineTrigger = await within(topbarActions).findByRole("button", { name: "回复目录" });

      headingRectReads = 0;
      await act(async () => {
        position = 80;
        fireEvent.scroll(scroll);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        position = 160;
        fireEvent.scroll(scroll);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // Sheet is closed: zero heading rect reads during scroll frames.
      expect(headingRectReads).toBe(0);

      // Opening the sheet refreshes active heading on demand (at position=160,
      // chapter 3's top is 26 + 200 - 160 = 66 <= readingLine 108).
      fireEvent.click(outlineTrigger);
      const sheet = await screen.findByRole("dialog", { name: "回复目录" });
      expect(within(sheet).getByRole("button", { name: "甲第 3 节" })).toHaveAttribute("aria-current", "location");
    } finally {
      vi.stubGlobal("matchMedia", originalMatchMedia);
    }
  });
});
