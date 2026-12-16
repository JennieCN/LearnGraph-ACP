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

describe("display math aligned blocks and trailing CJK inline math", () => {
  const CANTOR_DIAGONAL_SAMPLE = [
    "- **第一步：反证法（Proof by Contradiction）证明 $(0, 1)$ 不可数**",
    "  1. **提出反设**：假设开区间 $(0, 1)$ 是**可数的**。因为 $(0,1)$ 显然是无限集，所以一定能把 $(0, 1)$ 里**所有**实数一个不漏地排成一张无限清单（每个数写成无限小数形式，有限小数后面补 `0`）：",
    "     $$\\begin{aligned}",
    "     1 &\\leftrightarrow x_1 = 0.\\mathbf{a_{11}}a_{12}a_{13}a_{14}\\dots \\\\",
    "     2 &\\leftrightarrow x_2 = 0.a_{21}\\mathbf{a_{22}}a_{23}a_{24}\\dots \\\\",
    "     3 &\\leftrightarrow x_3 = 0.a_{31}a_{32}\\mathbf{a_{33}}a_{34}\\dots \\\\",
    "     &\\;\\;\\vdots \\\\",
    "     n &\\leftrightarrow x_n = 0.a_{n1}a_{n2}\\dots \\mathbf{a_{nn}}\\dots",
    "     \\end{aligned}$$",
    "     *(其中 $a_{nn}$ 是第 $n$ 个数小数点后的第 $n$ 位数字——刚好构成一条**主对角线**。)*",
    "  2. **沿对角线“对着干”，构造新数 $b$**：",
    "     构造一个小数 $b = 0.b_1b_2b_3\\dots b_n\\dots \\in (0, 1)$，第 $n$ 位数字 $b_n$ 的选法是**故意不等于对角线上的 $a_{nn}$**：",
    "     $$b_n = \\begin{cases} 4, & \\text{if } a_{nn} \\ne 4 \\\\ 7, & \\text{if } a_{nn} = 4 \\end{cases}$$",
    "     *(小贴士：避开选 `0` 和 `9`，彻底杜绝 $0.4999\\dots = 0.5000\\dots$ 这种小数不唯一的钻空子问题；)*",
  ].join("\n");

  function visibleTextWithoutMathMl(container: HTMLElement): string {
    const clone = container.cloneNode(true) as HTMLElement;
    for (const mathml of clone.querySelectorAll(".katex-mathml")) {
      mathml.remove();
    }
    return clone.textContent ?? "";
  }

  it("renders indented multi-line $$\\begin{aligned}...\\end{aligned}$$ without leaking raw TeX or swallowing trailing CJK emphasis", () => {
    const view = render(
      <LazyStreamdown codeHighlight="plain" isAnimating={false}>
        {CANTOR_DIAGONAL_SAMPLE}
      </LazyStreamdown>,
    );

    expect(view.container.querySelector(".katex-error")).toBeNull();
    const displayAnnotations = Array.from(
      view.container.querySelectorAll(".katex-display annotation"),
    ).map((el) => el.textContent ?? "");
    expect(displayAnnotations.length).toBe(2);
    expect(displayAnnotations[0]).toContain("\\begin{aligned}");
    expect(displayAnnotations[0]).toContain("\\end{aligned}");
    expect(displayAnnotations[1]).toContain("\\begin{cases}");

    const visible = visibleTextWithoutMathMl(view.container);
    expect(visible).not.toContain("\\end{aligned}");
    expect(visible).not.toContain("\\leftrightarrow");
    expect(visible).not.toContain("$$");
    expect(visible).not.toContain("*(其中");
    expect(visible).not.toContain("**主对角线**");

    const emTexts = Array.from(view.container.querySelectorAll("em")).map(
      (el) => el.textContent ?? "",
    );
    expect(emTexts.some((t) => t.includes("其中") && t.includes("主对角线"))).toBe(true);
    const strongTexts = Array.from(
      view.container.querySelectorAll('strong, [data-streamdown="strong"]'),
    ).map((el) => el.textContent ?? "");
    expect(strongTexts).toContain("主对角线");
    view.unmount();
  });

  it("renders the same Cantor diagonal proof cleanly in IncrementalMarkdown (streaming and settled)", () => {
    const epoch = {};
    const midpoint = CANTOR_DIAGONAL_SAMPLE.indexOf("\\end{aligned}$$");
    const view = render(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={true}
        text={CANTOR_DIAGONAL_SAMPLE.slice(0, midpoint)}
      />,
    );

    view.rerender(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={false}
        text={CANTOR_DIAGONAL_SAMPLE}
      />,
    );

    expect(view.container.querySelector(".katex-error")).toBeNull();
    expect(view.container.querySelectorAll(".katex-display").length).toBe(2);
    const visible = visibleTextWithoutMathMl(view.container);
    expect(visible).not.toContain("\\end{aligned}");
    expect(visible).not.toContain("$$");
    expect(visible).not.toContain("*(其中");
    expect(
      Array.from(
        view.container.querySelectorAll('strong, [data-streamdown="strong"]'),
      ).map((el) => el.textContent),
    ).toContain("主对角线");
    view.unmount();
  });

  it("handles Chinese colon followed by aligned/cases/matrix, single-$ align, and preserves code spans", () => {
    const sample = [
      "1. 紧跟中文冒号：$$\\begin{aligned}",
      "   a &= 1 \\\\",
      "   b &= 2",
      "   \\end{aligned}$$ *(其中 $a$ 是**常数**。)*",
      "2. 矩阵：$$\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}$$",
      "3. 单美元 align 环境：$\\begin{align} x &= 1 \\\\ y &= 2 \\end{align}$",
      "4. 行内代码保护：`$$\\begin{aligned} x \\end{aligned}$$`",
    ].join("\n");

    const view = render(
      <LazyStreamdown codeHighlight="plain" isAnimating={false}>
        {sample}
      </LazyStreamdown>,
    );

    expect(view.container.querySelector(".katex-error")).toBeNull();
    expect(view.container.querySelectorAll(".katex-display").length).toBe(3);
    const codeText = view.container.querySelector("code")?.textContent ?? "";
    expect(codeText).toBe("$$\\begin{aligned} x \\end{aligned}$$");
    const strongTexts = Array.from(
      view.container.querySelectorAll('strong, [data-streamdown="strong"]'),
    ).map((el) => el.textContent ?? "");
    expect(strongTexts).toContain("常数");
    view.unmount();
  });

  it("keeps a blank-line multi-line display math block intact across IncrementalMarkdown freezing", () => {
    const doc = [
      "引言段落。",
      "",
      "$$\\begin{aligned}",
      "a &= 1 \\\\",
      "",
      "b &= 2",
      "\\end{aligned}$$",
      "",
      "后续段落一。",
      "",
      "后续段落二。",
      "",
      "后续段落三。",
    ].join("\n");

    const epoch = {};
    const view = render(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={true}
        text={doc.slice(0, doc.indexOf("b &= 2"))}
      />,
    );
    view.rerender(
      <IncrementalMarkdown
        codeHighlight="plain"
        epoch={epoch}
        isAnimating={false}
        text={doc}
      />,
    );

    expect(view.container.querySelector(".katex-error")).toBeNull();
    expect(view.container.querySelectorAll(".katex-display").length).toBe(1);
    const visible = visibleTextWithoutMathMl(view.container);
    expect(visible).not.toContain("$$");
    expect(visible).toContain("后续段落三。");
    view.unmount();
  });
});
