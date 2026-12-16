import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Files,
  GraduationCap,
  MessageSquareText,
  Network,
} from "lucide-react";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import {
  getMobileTabId,
  isMobilePrimaryTabPath,
  type MobileTabId,
} from "@/lib/mobile-shell";
import { haptic } from "@/lib/native-bridge";
import { cn } from "@/lib/utils";

const EDITABLE_SELECTOR =
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="range"]):not([type="file"]):not([type="hidden"]), textarea, select, [contenteditable="true"], [contenteditable=""]';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.matches(EDITABLE_SELECTOR);
}

/**
 * Paradigm-A visibility contract:
 * The 4-tab bottom bar is shown ONLY on the 4 primary tab pages
 * (`/w/:wid/chats`, `/graphs`, `/practice`, `/sources`) and hides whenever
 * the user enters any secondary detail route or opens the soft keyboard.
 */
export function shouldHideMobileTabBar({
  isSettings = false,
  isChat = false,
  keyboardOpen,
  pathname,
  isPracticeSession,
  isDocumentReader,
}: {
  isSettings?: boolean;
  isChat?: boolean;
  keyboardOpen: boolean;
  pathname?: string;
  isPracticeSession?: boolean;
  isDocumentReader?: boolean;
}): boolean {
  if (
    isSettings ||
    isChat ||
    keyboardOpen ||
    Boolean(isPracticeSession) ||
    Boolean(isDocumentReader)
  ) {
    return true;
  }
  if (typeof pathname === "string" && pathname.length > 0) {
    return !isMobilePrimaryTabPath(pathname);
  }
  return false;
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

function resolveTabScrollContainer(tabId: MobileTabId): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (tabId === "chats") {
    return (
      document.querySelector<HTMLElement>('[data-mobile-primary-scroll="chats"]') ??
      document.querySelector<HTMLElement>(".workspace-main")
    );
  }
  if (tabId === "sources") {
    return (
      document.querySelector<HTMLElement>(".file-library-scroll") ??
      document.querySelector<HTMLElement>(".workspace-main")
    );
  }
  return document.querySelector<HTMLElement>(".workspace-main");
}

function scrollTabContainerToTop(tabId: MobileTabId): void {
  const scroller = resolveTabScrollContainer(tabId);
  if (!scroller) return;
  if (typeof scroller.scrollTo === "function") {
    try {
      scroller.scrollTo({ top: 0, behavior: "smooth" });
      return;
    } catch {
      // Fall through to direct assignment in jsdom / legacy browsers.
    }
  }
  scroller.scrollTop = 0;
}

export interface MobileTabBarProps {
  workspaceId: string;
  hidden?: boolean;
  /** Optional scroll-to-top override when re-tapping the currently active tab. */
  onReselectTab?: (tabId: MobileTabId) => void;
}

export function MobileTabBar({
  workspaceId,
  hidden = false,
  onReselectTab,
}: MobileTabBarProps) {
  useUiLocale();
  const { pathname } = useLocation();
  const navigate = useNavigate();

  const base = `/w/${workspaceId}`;
  const activeTab = getMobileTabId(pathname);

  const tabs: Array<{
    id: MobileTabId;
    label: string;
    path: string;
    icon: typeof MessageSquareText;
  }> = [
    {
      id: "chats",
      label: translateUi("对话", "Chats"),
      path: `${base}/chats`,
      icon: MessageSquareText,
    },
    {
      id: "graphs",
      label: translateUi("图谱", "Graphs"),
      path: `${base}/graphs`,
      icon: Network,
    },
    {
      id: "practice",
      label: translateUi("练习", "Practice"),
      path: `${base}/practice`,
      icon: GraduationCap,
    },
    {
      id: "sources",
      label: translateUi("资料", "Sources"),
      path: `${base}/sources`,
      icon: Files,
    },
  ];

  const handleSelectTab = (tabId: MobileTabId, targetPath: string) => {
    if (activeTab === tabId) {
      haptic(1);
      if (onReselectTab) {
        onReselectTab(tabId);
      } else {
        scrollTabContainerToTop(tabId);
      }
      return;
    }
    haptic(1);
    navigate(targetPath);
  };

  return (
    <nav
      aria-hidden={hidden || undefined}
      aria-label={translateUi("底部主导航", "Bottom primary navigation")}
      className={cn("mobile-tab-bar", hidden && "is-hidden")}
      data-ios-lock-touch="true"
      data-mobile-tab-bar-state={hidden ? "hidden" : "visible"}
    >
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        return (
          <button
            aria-current={isActive ? "page" : undefined}
            className={cn("mobile-tab-bar__item", isActive && "is-active")}
            data-tab-id={tab.id}
            key={tab.id}
            onClick={() => handleSelectTab(tab.id, tab.path)}
            tabIndex={hidden ? -1 : 0}
            type="button"
          >
            <Icon aria-hidden="true" className="mobile-tab-bar__icon" />
            <span className="mobile-tab-bar__label">{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
