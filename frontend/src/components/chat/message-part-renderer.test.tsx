import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { renderWithProviders } from "@/test/render";
import type { MessagePart } from "@/types/sessions";
import { MessagePartRenderer } from "./message-part-renderer";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-test" }),
}));

describe("MessagePartRenderer web tools & source_list", () => {
  it("renders friendly Chinese title with URL summary for read_url_content and clickable safe links when expanded", () => {
    const part: MessagePart = {
      id: "tool-read-url",
      type: "tool_call",
      status: "completed",
      content: "已读取网页：https://docs.python.org/3/library/asyncio.html",
      data: {
        tool_name: "read_url_content",
        title: "read_url_content",
        input: {
          url: "https://docs.python.org/3/library/asyncio.html",
        },
        output: {
          title: "asyncio — Asynchronous I/O",
          url: "https://docs.python.org/3/library/asyncio.html",
          summary: "Python asyncio official documentation",
        },
      },
    };

    renderWithProviders(
      <TooltipProvider>
        <MessagePartRenderer part={part} />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", {
      name: /读取网页 · docs\.python\.org\/3\/library\/asyncio\.html/,
    });
    expect(trigger).toBeInTheDocument();

    fireEvent.click(trigger);

    const linksSection = document.querySelector('[data-web-tool-links="true"]');
    expect(linksSection).not.toBeNull();
    const link = within(linksSection as HTMLElement).getByRole("link", {
      name: /asyncio — Asynchronous I\/O/,
    });
    expect(link).toHaveAttribute(
      "href",
      "https://docs.python.org/3/library/asyncio.html",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("renders fallback title for read_url_content when URL is missing or unsafe", () => {
    const part: MessagePart = {
      id: "tool-read-unsafe",
      type: "tool_call",
      status: "completed",
      content: "",
      data: {
        tool_name: "read_url_content",
        input: { url: "javascript:alert(1)" },
        output: { url: "javascript:alert(1)", title: "XSS payload" },
      },
    };

    renderWithProviders(
      <TooltipProvider>
        <MessagePartRenderer part={part} />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", { name: /读取网页/ });
    expect(trigger).not.toHaveTextContent("javascript:");

    fireEvent.click(trigger);
    expect(document.querySelector('[data-web-tool-links="true"]')).toBeNull();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("extracts safe http(s) links and blocks javascript:/data: XSS links in search_web and lg_web_search outputs", () => {
    const part: MessagePart = {
      id: "tool-search-web",
      type: "tool_call",
      status: "completed",
      content: "已完成联网搜索",
      data: {
        tool_name: "search_web",
        input: { query: "vitest security" },
        output: {
          results: [
            {
              title: "Vitest Official Docs",
              url: "https://vitest.dev/guide/",
              snippet: "Next Generation Testing Framework",
            },
            {
              title: "HTTP Reference",
              url: "http://example.org/docs",
            },
            {
              title: "Malicious JS",
              url: "javascript:alert(document.cookie)",
            },
            {
              title: "Malicious Data URI",
              url: "data:text/html,<script>alert(1)</script>",
            },
          ],
        },
      },
    };

    renderWithProviders(
      <TooltipProvider>
        <MessagePartRenderer part={part} />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", { name: /搜索 vitest security/ });
    fireEvent.click(trigger);

    const linksSection = document.querySelector('[data-web-tool-links="true"]') as HTMLElement;
    expect(linksSection).not.toBeNull();
    const links = within(linksSection).getAllByRole("link");
    expect(links).toHaveLength(2);

    expect(links[0]).toHaveAttribute("href", "https://vitest.dev/guide/");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");

    expect(links[1]).toHaveAttribute("href", "http://example.org/docs");
    expect(links[1]).toHaveAttribute("target", "_blank");
    expect(links[1]).toHaveAttribute("rel", "noopener noreferrer");

    expect(within(linksSection).queryByText("Malicious JS")).not.toBeInTheDocument();
    expect(within(linksSection).queryByText("Malicious Data URI")).not.toBeInTheDocument();
  });

  it("extracts clickable links from markdown text output in web_fetch / lg_web_fetch while rejecting javascript: links", () => {
    const part: MessagePart = {
      id: "tool-lg-fetch",
      type: "tool_call",
      status: "completed",
      content: "",
      data: {
        tool_name: "lg_web_fetch",
        input: { url: "https://example.com/article" },
        output:
          "Read [Safe Spec](https://spec.example.com/v1) and [Evil](javascript:alert(1)).",
      },
    };

    renderWithProviders(
      <TooltipProvider>
        <MessagePartRenderer part={part} />
      </TooltipProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /读取网页 · example\.com\/article/ }),
    );

    const linksSection = document.querySelector('[data-web-tool-links="true"]') as HTMLElement;
    expect(linksSection).not.toBeNull();
    const links = within(linksSection).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://spec.example.com/v1",
      "https://example.com/article",
    ]);
    for (const a of links) {
      expect(a).toHaveAttribute("target", "_blank");
      expect(a).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("renders source_list cards with clickable external links including untitled URLs and filters unsafe protocols", () => {
    const sourcePart: MessagePart = {
      id: "part-sources",
      type: "source_list",
      status: "completed",
      data: {
        results: [
          {
            index: 1,
            title: "RFC 9110",
            url: "https://www.rfc-editor.org/rfc/rfc9110",
            site_name: "RFC Editor",
            snippet: "HTTP Semantics specification",
          },
          {
            index: 2,
            url: "https://example.com/no-title",
          },
          {
            index: 3,
            title: "Blocked XSS",
            url: "javascript:alert(1)",
          },
        ],
      },
    };

    renderWithProviders(
      <TooltipProvider>
        <MessagePartRenderer part={sourcePart} />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", { name: /参考了\s*2\s*个来源/ });
    fireEvent.click(trigger);

    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", "https://www.rfc-editor.org/rfc/rfc9110");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(links[1]).toHaveAttribute("href", "https://example.com/no-title");
    expect(links[1]).toHaveAttribute("target", "_blank");
    expect(links[1]).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByText("Blocked XSS")).not.toBeInTheDocument();
  });
});
