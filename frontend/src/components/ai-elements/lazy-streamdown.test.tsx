import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { code as shikiCodePlugin } from "@streamdown/code";
import { IncrementalMarkdown } from "@/components/ai-elements/incremental-markdown";
import {
  LazyStreamdown,
  resolveStreamdownPlugins,
} from "@/components/ai-elements/lazy-streamdown";

describe("LazyStreamdown codeHighlight mode", () => {
  it("uses the no-op plain highlighter for plain mode and shiki for shiki mode", () => {
    const plainPlugins = resolveStreamdownPlugins("plain");
    const shikiPlugins = resolveStreamdownPlugins("shiki");

    const plainCode = plainPlugins.code as {
      name: string;
      highlight: (...args: unknown[]) => unknown;
    };
    expect(plainCode.name).toBe("plain");
    expect(plainCode.highlight({ code: "const x = 1;", language: "ts", themes: ["github-light", "github-dark"] })).toBeNull();
    expect(shikiPlugins.code).toBe(shikiCodePlugin);
  });

  it("does not invoke shiki highlight while codeHighlight='plain' is active", async () => {
    const spy = vi.spyOn(shikiCodePlugin, "highlight");
    try {
      const view = render(
        <LazyStreamdown codeHighlight="plain">
          {"```ts\nconst answer = 42;\n```"}
        </LazyStreamdown>,
      );

      await waitFor(() =>
        expect(
          view.container.querySelector('[data-streamdown="code-block-body"]'),
        ).toBeInTheDocument(),
      );
      expect(
        view.container.querySelector('[data-streamdown="code-block-body"]'),
      ).toHaveTextContent("const answer = 42;");
      expect(spy).not.toHaveBeenCalled();

      view.rerender(
        <LazyStreamdown codeHighlight="shiki">
          {"```ts\nconst answer = 42;\n```"}
        </LazyStreamdown>,
      );

      await waitFor(() => expect(spy).toHaveBeenCalled());
    } finally {
      spy.mockRestore();
    }
  });
});

describe("half-open math interval rendering without streamdown:incomplete-link pollution", () => {
  const HALF_OPEN_SAMPLE =
    "反例：半开区间 $[2, \\infty) \\subseteq (3, \\infty)$ 不成立，例如数字 2.5 属于前者但不属于后者。";

  it("never emits streamdown:incomplete-link in LazyStreamdown for both static and streaming modes", () => {
    const staticView = render(
      <LazyStreamdown codeHighlight="plain" isAnimating={false}>
        {HALF_OPEN_SAMPLE}
      </LazyStreamdown>,
    );
    expect(staticView.container.textContent).toContain("例如数字");
    expect(staticView.container.textContent).not.toContain("streamdown:incomplete-link");
    expect(staticView.container.innerHTML).not.toContain("streamdown:incomplete-link");
    staticView.unmount();

    const streamingView = render(
      <LazyStreamdown codeHighlight="plain" isAnimating={true}>
        {HALF_OPEN_SAMPLE}
      </LazyStreamdown>,
    );
    expect(streamingView.container.textContent).toContain("例如数字");
    expect(streamingView.container.textContent).not.toContain("streamdown:incomplete-link");
    expect(streamingView.container.innerHTML).not.toContain("streamdown:incomplete-link");
    streamingView.unmount();
  });

  it("never emits streamdown:incomplete-link in IncrementalMarkdown during streaming or after settling", () => {
    const epoch = {};
    const prefix = "先看定义：\n\n半开区间 $[2, \\infty) \\subseteq (3, \\infty)$，例如数字";
    const view = render(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={true}
        text={prefix}
      />,
    );
    expect(view.container.textContent).toContain("例如数字");
    expect(view.container.textContent).not.toContain("streamdown:incomplete-link");
    expect(view.container.innerHTML).not.toContain("streamdown:incomplete-link");

    // Append more chunks and then settle (isAnimating -> false).
    const full = `${prefix} 2.5。\n\n再举一个例子：$[0, 1)$，例如数字 0.5`;
    view.rerender(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={true}
        text={full}
      />,
    );
    expect(view.container.textContent).toContain("例如数字 0.5");
    expect(view.container.textContent).not.toContain("streamdown:incomplete-link");
    expect(view.container.innerHTML).not.toContain("streamdown:incomplete-link");

    view.rerender(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={false}
        text={full}
      />,
    );
    expect(view.container.textContent).toContain("例如数字 0.5");
    expect(view.container.textContent).not.toContain("streamdown:incomplete-link");
    expect(view.container.innerHTML).not.toContain("streamdown:incomplete-link");
    view.unmount();
  });
});
