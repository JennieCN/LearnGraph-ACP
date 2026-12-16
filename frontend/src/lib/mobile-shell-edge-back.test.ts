import { describe, expect, it } from "vitest";
import {
  getMobileParentTabPath,
  getMobileTabId,
  isMobilePrimaryTabPath,
  isSecondaryDetailRoute,
  resolveDetailParentRoute,
} from "./mobile-shell";

describe("mobile-shell Paradigm-A routing & parent derivation", () => {
  it("recognizes the 4 primary tabs and rejects secondary routes", () => {
    expect(isMobilePrimaryTabPath("/w/ws-1/chats")).toBe(true);
    expect(isMobilePrimaryTabPath("/w/ws-1/graphs")).toBe(true);
    expect(isMobilePrimaryTabPath("/w/ws-1/practice")).toBe(true);
    expect(isMobilePrimaryTabPath("/w/ws-1/sources")).toBe(true);

    expect(getMobileTabId("/w/ws-1/chats")).toBe("chats");
    expect(getMobileTabId("/w/ws-1/graphs")).toBe("graphs");
    expect(getMobileTabId("/w/ws-1/practice")).toBe("practice");
    expect(getMobileTabId("/w/ws-1/sources")).toBe("sources");

    expect(isMobilePrimaryTabPath("/w/ws-1/chat/new")).toBe(false);
    expect(isMobilePrimaryTabPath("/w/ws-1/chat/sess-1")).toBe(false);
    expect(isMobilePrimaryTabPath("/w/ws-1/graphs/graph-9")).toBe(false);
    expect(isMobilePrimaryTabPath("/w/ws-1/practice/session/ps-3")).toBe(false);
    expect(isMobilePrimaryTabPath("/w/ws-1/documents/doc-42")).toBe(false);
    expect(getMobileTabId("/w/ws-1/chat/sess-1")).toBeNull();
  });

  it("identifies all Paradigm-A secondary detail routes accurately", () => {
    expect(isSecondaryDetailRoute("/w/ws-1/chat/new")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/chat/sess-1")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/documents/doc-42")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/graphs/graph-9")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/practice/session/ps-3")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/artifacts")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/memory")).toBe(true);
    expect(isSecondaryDetailRoute("/w/ws-1/settings/general")).toBe(true);

    expect(isSecondaryDetailRoute("/w/ws-1/chats")).toBe(false);
    expect(isSecondaryDetailRoute("/w/ws-1/graphs")).toBe(false);
    expect(isSecondaryDetailRoute("/w/ws-1/practice")).toBe(false);
    expect(isSecondaryDetailRoute("/w/ws-1/sources")).toBe(false);
  });

  it("derives parent tab paths for every secondary workspace route", () => {
    expect(getMobileParentTabPath("/w/ws-1/chats")).toBeNull();
    expect(getMobileParentTabPath("/w/ws-1/chat/sess-1")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/chat/new")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/graphs/graph-9")).toBe("/w/ws-1/graphs");
    expect(getMobileParentTabPath("/w/ws-1/capabilities")).toBe("/w/ws-1/graphs");
    expect(getMobileParentTabPath("/w/ws-1/goals/g-1/confirm")).toBe("/w/ws-1/graphs");
    expect(getMobileParentTabPath("/w/ws-1/learn/joint")).toBe("/w/ws-1/graphs");
    expect(getMobileParentTabPath("/w/ws-1/practice/session/ps-3")).toBe("/w/ws-1/practice");
    expect(getMobileParentTabPath("/w/ws-1/practice/report/ps-3")).toBe("/w/ws-1/practice");
    expect(getMobileParentTabPath("/w/ws-1/documents/doc-42")).toBe("/w/ws-1/sources");
    expect(getMobileParentTabPath("/w/ws-1/settings/models")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/artifacts")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/channels/c-1")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/memory")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/reflections/r-1")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/schedules")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/home")).toBe("/w/ws-1/chats");
    expect(getMobileParentTabPath("/w/ws-1/learning-plan")).toBe("/w/ws-1/chats");

    expect(resolveDetailParentRoute("ws-1", "/w/ws-1/documents/doc-42")).toBe("/w/ws-1/sources");
    expect(resolveDetailParentRoute("ws-1", "/w/ws-1/graphs/graph-9")).toBe("/w/ws-1/graphs");
    expect(resolveDetailParentRoute("ws-1", "/w/ws-1/practice/session/ps-3")).toBe("/w/ws-1/practice");
    expect(resolveDetailParentRoute("ws-1", "/w/ws-1/chat/s-1")).toBe("/w/ws-1/chats");
  });
});
