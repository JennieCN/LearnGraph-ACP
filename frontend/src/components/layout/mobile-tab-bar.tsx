import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Files,
  GraduationCap,
  Menu,
  MessageSquareText,
  Network,
} from "lucide-react";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const EDITABLE_SELECTOR =
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="range"]):not([type="file"]):not([type="hidden"]), textarea, select, [contenteditable="true"], [contenteditable=""]';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.matches(EDITABLE_SELECTOR);
}

export function shouldHideMobileTabBar({
  isSettings,
  isChat,
  keyboardOpen,
  pathname,
  isPracticeSession,
  isDocumentReader,
}: {
  isSettings: boolean;
  isChat: boolean;
  keyboardOpen: boolean;
  pathname?: string;
  isPracticeSession?: boolean;
  isDocumentReader?: boolean;
}): boolean {
  // Chat pages anchor their composer directly to the bottom safe area (like
  // native iOS chat apps), and practice sessions / document reader run in an
  // immersive full-height layout, so the tab bar stays hidden there and never
  // covers action bars or fights the iOS keyboard.
  const isImmersiveRoute =
    Boolean(isPracticeSession) ||
    Boolean(isDocumentReader) ||
    (typeof pathname === "string" &&
      (pathname.includes("/practice/session/") ||
        pathname.includes("/documents/")));
  return isSettings || isChat || keyboardOpen || isImmersiveRoute;
}

/**
 * Tracks whether the mobile soft keyboard or an active text input should hide
 * the bottom tab bar on non-chat pages so it never fights the iOS keyboard.
 */
export function useMobileKeyboardVisibility(): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let blurTimer: number | null = null;
    let viewportOpen = false;
    let inputFocused = isEditableElement(document.activeElement);

    const sync = () => {
      setKeyboardOpen(viewportOpen || inputFocused);
    };

    const checkViewport = () => {
      const vp = window.visualViewport;
      if (!vp) {
        viewportOpen = false;
        sync();
        return;
      }
      if (Math.abs(vp.scale - 1) > 0.01) {
        viewportOpen = false;
        sync();
        return;
      }
      const layoutHeight = Math.max(
        window.innerHeight,
        document.documentElement.clientHeight,
      );
      // Do NOT add vp.offsetTop here: iOS Safari pans offsetTop > 0 while the
      // keyboard is open, which previously made (vp.height + vp.offsetTop)
      // equal layoutHeight and falsely reported the keyboard as closed.
      viewportOpen = layoutHeight - vp.height > 120;
      sync();
    };

    const onFocusIn = (event: FocusEvent) => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      if (isEditableElement(event.target)) {
        inputFocused = true;
        sync();
      }
    };

    const onFocusOut = () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        inputFocused = isEditableElement(document.activeElement);
        checkViewport();
      }, 90);
    };

    checkViewport();
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    window.visualViewport?.addEventListener("resize", checkViewport);
    window.visualViewport?.addEventListener("scroll", checkViewport);
    window.addEventListener("resize", checkViewport);

    return () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      window.visualViewport?.removeEventListener("resize", checkViewport);
      window.visualViewport?.removeEventListener("scroll", checkViewport);
      window.removeEventListener("resize", checkViewport);
    };
  }, []);

  return keyboardOpen;
}

export interface MobileTabBarProps {
  workspaceId: string;
  activeChatSessionId?: string | null;
  moreOpen: boolean;
  hidden?: boolean;
  onToggleMore: () => void;
}

export function MobileTabBar({
  workspaceId,
  activeChatSessionId,
  moreOpen,
  hidden = false,
  onToggleMore,
}: MobileTabBarProps) {
  useUiLocale();
  const { pathname } = useLocation();
  const navigate = useNavigate();

  const base = `/w/${workspaceId}`;
  const chatTarget =
    activeChatSessionId && activeChatSessionId !== "new"
      ? `${base}/chat/${activeChatSessionId}`
      : `${base}/chat/new`;

  const isChatActive = !moreOpen && pathname.includes("/chat/");
  const isGraphsActive =
    !moreOpen &&
    (pathname.includes("/graphs") || pathname.includes("/capabilities"));
  const isPracticeActive = !moreOpen && pathname.includes("/practice");
  const isSourcesActive =
    !moreOpen &&
    (pathname.includes("/sources") || pathname.includes("/documents/"));
  const isMoreActive =
    moreOpen ||
    (!isChatActive && !isGraphsActive && !isPracticeActive && !isSourcesActive);

  const navigateTab = (target: string) => {
    if (moreOpen) onToggleMore();
    if (pathname !== target) navigate(target);
  };

  return (
    <nav
      aria-hidden={hidden || undefined}
      aria-label={translateUi("底部主导航", "Bottom primary navigation")}
      className={cn("mobile-tab-bar", hidden && "is-hidden")}
      data-mobile-tab-bar-state={hidden ? "hidden" : "visible"}
    >
      <button
        aria-current={isChatActive ? "page" : undefined}
        className={cn("mobile-tab-bar__item", isChatActive && "is-active")}
        data-tab-id="chat"
        onClick={() => navigateTab(chatTarget)}
        tabIndex={hidden ? -1 : 0}
        type="button"
      >
        <MessageSquareText aria-hidden="true" className="mobile-tab-bar__icon" />
        <span className="mobile-tab-bar__label">
          {translateUi("对话", "Chat")}
        </span>
      </button>

      <button
        aria-current={isGraphsActive ? "page" : undefined}
        className={cn("mobile-tab-bar__item", isGraphsActive && "is-active")}
        data-tab-id="graphs"
        onClick={() => navigateTab(`${base}/graphs`)}
        tabIndex={hidden ? -1 : 0}
        type="button"
      >
        <Network aria-hidden="true" className="mobile-tab-bar__icon" />
        <span className="mobile-tab-bar__label">
          {translateUi("图谱", "Graphs")}
        </span>
      </button>

      <button
        aria-current={isPracticeActive ? "page" : undefined}
        className={cn("mobile-tab-bar__item", isPracticeActive && "is-active")}
        data-tab-id="practice"
        onClick={() => navigateTab(`${base}/practice`)}
        tabIndex={hidden ? -1 : 0}
        type="button"
      >
        <GraduationCap aria-hidden="true" className="mobile-tab-bar__icon" />
        <span className="mobile-tab-bar__label">
          {translateUi("练习", "Practice")}
        </span>
      </button>

      <button
        aria-current={isSourcesActive ? "page" : undefined}
        className={cn("mobile-tab-bar__item", isSourcesActive && "is-active")}
        data-tab-id="sources"
        onClick={() => navigateTab(`${base}/sources`)}
        tabIndex={hidden ? -1 : 0}
        type="button"
      >
        <Files aria-hidden="true" className="mobile-tab-bar__icon" />
        <span className="mobile-tab-bar__label">
          {translateUi("资料", "Sources")}
        </span>
      </button>

      <button
        aria-expanded={moreOpen}
        aria-label={translateUi("更多", "More")}
        className={cn("mobile-tab-bar__item", isMoreActive && "is-active")}
        data-tab-id="more"
        onClick={onToggleMore}
        tabIndex={hidden ? -1 : 0}
        type="button"
      >
        <Menu aria-hidden="true" className="mobile-tab-bar__icon" />
        <span className="mobile-tab-bar__label">
          {translateUi("更多", "More")}
        </span>
      </button>
    </nav>
  );
}
