import { describe, expect, it } from "vitest";
import {
  hasUnclosedDisplayMath,
  mathMarkdown,
  normalizeLatexDelimiters,
} from "./markdown";

describe("typed math", () => {
  it.each([String.raw`x=\frac{d}{v}`, String.raw`$$x=\frac{d}{v}$$`, String.raw`\[x=\frac{d}{v}\]`, String.raw`$x=\frac{d}{v}$`, String.raw`$$\[x=\frac{d}{v}\]$$`])("wraps %s exactly once", text => {
    expect(mathMarkdown(text)).toBe("$$\n" + String.raw`x=\frac{d}{v}` + "\n$$");
  });
  it("preserves code and existing prose math normalization", () => {
    expect(normalizeLatexDelimiters("```js\nconst x = '\\(x\\)'\n```\n\\(x\\)")).toBe("```js\nconst x = '\\(x\\)'\n```\n$x$");
    expect(mathMarkdown("$x$", true)).toBe("$x$");
  });
});

describe("normalizeLatexDelimiters", () => {
  it("normalizes indented multi-line $$\\begin{aligned}...\\end{aligned}$$ inside list items idempotently", () => {
    const input = [
      "  1. 提出反设：",
      "     $$\\begin{aligned}",
      "     1 &\\leftrightarrow x_1 \\\\",
      "     2 &\\leftrightarrow x_2",
      "     \\end{aligned}$$",
      "     *(其中 $a_{nn}$ 构成**主对角线**。)*",
    ].join("\n");

    const expected = [
      "  1. 提出反设：",
      "     $$",
      "     \\begin{aligned}",
      "     1 &\\leftrightarrow x_1 \\\\",
      "     2 &\\leftrightarrow x_2",
      "     \\end{aligned}",
      "     $$",
      "     *(其中 $a_{nn}$ 构成**主对角线**。)*",
    ].join("\n");

    const once = normalizeLatexDelimiters(input);
    expect(once).toBe(expected);
    expect(normalizeLatexDelimiters(once)).toBe(expected);
  });

  it("splits display math immediately after Chinese colon or prose while preserving list & blockquote prefixes", () => {
    const listInput = "  1. 推导：$$\\begin{aligned}\n     a &= 1\n     \\end{aligned}$$ *(说明)*";
    const listExpected = [
      "  1. 推导：",
      "     $$",
      "     \\begin{aligned}",
      "     a &= 1",
      "     \\end{aligned}",
      "     $$",
      "     *(说明)*",
    ].join("\n");
    expect(normalizeLatexDelimiters(listInput)).toBe(listExpected);
    expect(normalizeLatexDelimiters(listExpected)).toBe(listExpected);

    const quoteInput = "> 公式：\n> $$\\begin{aligned}\n> a &= 1\n> \\end{aligned}$$";
    const quoteExpected = "> 公式：\n> $$\n> \\begin{aligned}\n> a &= 1\n> \\end{aligned}\n> $$";
    expect(normalizeLatexDelimiters(quoteInput)).toBe(quoteExpected);
    expect(normalizeLatexDelimiters(quoteExpected)).toBe(quoteExpected);

    const bracketAfterColon = "  1. 提出反设：\\[a = 1\\]";
    expect(normalizeLatexDelimiters(bracketAfterColon)).toBe("  1. 提出反设：\n     $$\n     a = 1\n     $$");
  });

  it("promotes display-only single-$ environments and standalone multiline single-$ environments without desyncing on currency", () => {
    const input = "花了 $5，推导：$\\begin{align} a &= 1 \\\\ b &= 2 \\end{align}$";
    expect(normalizeLatexDelimiters(input)).toBe(
      "花了 $5，推导：\n$$\n\\begin{align} a &= 1 \\\\ b &= 2 \\end{align}\n$$",
    );

    const standalone = "  $\\begin{aligned}\n  a &= 1\n  \\end{aligned}$";
    expect(normalizeLatexDelimiters(standalone)).toBe(
      "  $$\n  \\begin{aligned}\n  a &= 1\n  \\end{aligned}\n  $$",
    );
  });

  it("preserves fenced code blocks, inline code, GFM tables, ATX headings, and escaped dollars", () => {
    const sample = [
      "## 标题 $$E = mc^2$$",
      "",
      "| A | B |",
      "| --- | --- |",
      "| $$x + 1$$ | \\[y + 2\\] |",
      "",
      "行内代码：`$$\\begin{aligned} a &= 1 \\end{aligned}$$` 与转义 \\$$x\\$$。",
      "",
      "```markdown",
      "$$\\begin{aligned}",
      "a &= 1",
      "\\end{aligned}$$",
      "```",
    ].join("\n");

    const normalized = normalizeLatexDelimiters(sample);
    expect(normalized).toContain("## 标题 $$E = mc^2$$");
    expect(normalized).toContain("| $$x + 1$$ | $$y + 2$$ |");
    expect(normalized).toContain("`$$\\begin{aligned} a &= 1 \\end{aligned}$$`");
    expect(normalized).toContain("\\$$x\\$$");
    expect(normalized).toContain("```markdown\n$$\\begin{aligned}\na &= 1\n\\end{aligned}$$\n```");
    expect(normalizeLatexDelimiters(normalized)).toBe(normalized);
  });

  it("normalizes unclosed streaming $$\\begin{aligned} opening fence and tracks unclosed display math", () => {
    const streaming = "  1. 提出反设：\n     $$\\begin{aligned}\n     1 &\\leftrightarrow x_1";
    expect(hasUnclosedDisplayMath(streaming)).toBe(true);
    expect(hasUnclosedDisplayMath(`${streaming}\n     \\end{aligned}$$`)).toBe(false);
    expect(hasUnclosedDisplayMath("```tex\n$$\\begin{aligned}\n```")).toBe(false);
    expect(normalizeLatexDelimiters(streaming)).toBe(
      "  1. 提出反设：\n     $$\n     \\begin{aligned}\n     1 &\\leftrightarrow x_1",
    );
  });
});
