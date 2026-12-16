import { useCallback, useEffect, useState } from "react";

let activeMessageId: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>-]{1,3}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isMessageReadAloudSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.speechSynthesis !== "undefined" &&
    typeof SpeechSynthesisUtterance === "function"
  );
}

export function stopMessageReadAloud(): void {
  if (typeof window !== "undefined" && window.speechSynthesis) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore WebKit speechSynthesis cancellation errors.
    }
  }
  if (activeMessageId !== null) {
    activeMessageId = null;
    notify();
  }
}

export function toggleMessageReadAloud(messageId: string, rawText: string): boolean {
  if (!isMessageReadAloudSupported()) return false;
  if (activeMessageId === messageId) {
    stopMessageReadAloud();
    return true;
  }
  const spoken = stripMarkdownForSpeech(rawText);
  if (!spoken) return false;
  stopMessageReadAloud();
  const utterance = new SpeechSynthesisUtterance(spoken.slice(0, 4000));
  utterance.onend = () => {
    if (activeMessageId === messageId) {
      activeMessageId = null;
      notify();
    }
  };
  utterance.onerror = () => {
    if (activeMessageId === messageId) {
      activeMessageId = null;
      notify();
    }
  };
  activeMessageId = messageId;
  notify();
  try {
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    activeMessageId = null;
    notify();
    return false;
  }
}

export function useMessageReadAloud(messageId: string): {
  speaking: boolean;
  supported: boolean;
  toggle: (text: string) => boolean;
} {
  const [speaking, setSpeaking] = useState(() => activeMessageId === messageId);

  useEffect(() => {
    const sync = () => setSpeaking(activeMessageId === messageId);
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, [messageId]);

  const toggle = useCallback(
    (text: string) => toggleMessageReadAloud(messageId, text),
    [messageId],
  );

  return {
    speaking,
    supported: isMessageReadAloudSupported(),
    toggle,
  };
}
