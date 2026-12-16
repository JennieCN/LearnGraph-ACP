import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_DIR = resolve(__dirname, "../..");

function readCss(relPath: string): string {
  return readFileSync(resolve(SRC_DIR, relPath), "utf8");
}

describe("iOS PWA v13 chat text completeness & single-scroller CSS contracts", () => {
  it("disables content-visibility: auto on settled messages, markdown blocks, and code blocks on mobile and iOS WebKit", () => {
    const alignmentCss = readCss("styles/chat-answer-alignment.css");
    const readingCss = readCss("components/chat/message-reading.css");

    // chat-answer-alignment.css must override settled message mounts and code blocks
    // under both @media (max-width: 767px) and @supports (-webkit-touch-callout: none).
    expect(alignmentCss).toMatch(
      /@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\.chat-message-mount\[data-settled="true"\][\s\S]*?content-visibility:\s*visible\s*!important;[\s\S]*?contain:\s*none\s*!important;/,
    );
    expect(alignmentCss).toMatch(
      /@supports\s*\(-webkit-touch-callout:\s*none\)\s*\{[\s\S]*?\.chat-message-mount\[data-settled="true"\][\s\S]*?content-visibility:\s*visible\s*!important;[\s\S]*?contain:\s*none\s*!important;/,
    );

    // message-reading.css must override .answer-markdown-flow > * on mobile and iOS.
    expect(readingCss).toMatch(
      /@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\.answer-markdown-flow\s*>\s*\*[\s\S]*?content-visibility:\s*visible\s*!important;[\s\S]*?contain:\s*none\s*!important;/,
    );
    expect(readingCss).toMatch(
      /@supports\s*\(-webkit-touch-callout:\s*none\)\s*\{[\s\S]*?\.answer-markdown-flow\s*>\s*\*[\s\S]*?content-visibility:\s*visible\s*!important;[\s\S]*?contain:\s*none\s*!important;/,
    );
  });

  it("locks .workspace-main--chat > .workspace-route-motion to a single bounded flex/height chain without outer scroll", () => {
    const indexCss = readCss("index.css");

    expect(indexCss).toMatch(
      /\.workspace-main--chat\s*>\s*\.workspace-route-motion\s*\{[\s\S]*?height:\s*100%;[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden;/,
    );
    expect(indexCss).toMatch(
      /\.workspace-route-motion\[data-route-animate="true"\]\[data-route-transition="push"\]/,
    );
    expect(indexCss).toMatch(
      /\.workspace-route-motion\[data-route-animate="true"\]\[data-route-transition="pop"\]/,
    );
  });

  it("reserves adequate bottom clearance above the phone composer dock and keeps display math horizontally scrollable", () => {
    const mobileChatCss = readCss("features/chat/mobile-chat-layout.css");
    const indexCss = readCss("index.css");

    expect(mobileChatCss).toMatch(
      /padding-block-end:\s*calc\(32px\s*\+\s*var\(--conversation-tail-space,\s*0px\)\)/,
    );
    expect(mobileChatCss).toMatch(
      /\.chat-canvas-page\.is-phone-viewport\s+\.is-assistant\s+\[data-message-content\]\s*\{[\s\S]*?overflow:\s*visible;/,
    );
    expect(indexCss).toMatch(
      /\[data-message-content\]\s+\.katex-display\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?overflow-x:\s*auto;/,
    );
  });
});
