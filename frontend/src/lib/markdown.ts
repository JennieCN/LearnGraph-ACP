/**
 * Models commonly emit TeX delimiters, fenced `latex` blocks, or non-canonical
 * display math (`$$\begin{aligned}...\end{aligned}$$` with content on the
 * opening/closing `$$` lines, or display math immediately following prose like
 * `：$$\begin{aligned}...`).
 *
 * `micromark-extension-math` (used by Streamdown / `remark-math`) parses text
 * after an opening `$$` on the same line as fence `meta` (which `rehype-katex`
 * discards) and only closes a `mathFlow` block on a line containing bare `$$`.
 * Normalize all display math constructs into canonical `$$\n...\n$$` blocks
 * while preserving container prefixes (list indentation, blockquote `> `),
 * code fences, inline code spans, headings, and GFM table rows.
 */

const DISPLAY_ONLY_ENV_RE =
  /\\begin\{(?:align\*?|alignat\*?|gather\*?|equation\*?|CD)\}/u;
const ANY_LATEX_ENV_RE = /\\begin\{[a-zA-Z*]+\}[\s\S]*\\end\{[a-zA-Z*]+\}/u;
const CONTAINER_ONLY_RE = /^[ \t]*(?:>[ \t]*)*$/u;
const ATX_HEADING_PREFIX_RE = /^[ \t]*(?:>[ \t]*)*#{1,6}[ \t]/u;

export function mathExpression(text: string): string {
  let source = text.trim();
  // Typed math nodes may contain delimiters despite the bare-TeX contract.
  // Unwrap before adding our own pair, including nested generated wrappers.
  for (let i = 0; i < 8; i++) {
    const match = source.match(/^\$\$([\s\S]*)\$\$$/u)
      ?? source.match(/^\\\[([\s\S]*)\\\]$/u)
      ?? source.match(/^\\\(([\s\S]*)\\\)$/u)
      ?? source.match(/^\$([^$][\s\S]*?)\$$/u);
    if (!match) break;
    source = match[1].trim();
  }
  return source;
}

export function mathMarkdown(text: string, inline = false): string {
  const source = mathExpression(text);
  return inline ? `$${source}$` : `$$\n${source}\n$$`;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Derive the continuation prefix (blockquote markers + list-content indentation)
 * for a line given the substring before an opening math delimiter.
 */
function lineContinuationPrefix(lineBeforeDelim: string): string {
  const match =
    /^([ \t]*(?:>[ \t]*)*)(?:(?:[-+*]|\d+[.)])[ \t]+)?/u.exec(lineBeforeDelim);
  if (!match) return "";
  const quotePrefix = match[1];
  const listMarker = match[0].slice(quotePrefix.length);
  return quotePrefix + " ".repeat(listMarker.length);
}

function isTableRowLine(beforeOpen: string, afterClose: string): boolean {
  if (/^[ \t]*(?:>[ \t]*)*\|/u.test(beforeOpen)) return true;
  return beforeOpen.includes("|") && afterClose.includes("|");
}

function ensureLinePrefix(line: string, prefix: string): string {
  if (!prefix) return line;
  if (line.startsWith(prefix)) return line;
  if (!line.trim()) {
    return prefix.includes(">") ? prefix.trimEnd() : "";
  }
  // Pure-space indentation: keep existing indent if >= target, otherwise pad to target.
  if (/^[ \t]+$/u.test(prefix)) {
    const leadingSpaces = /^[ ]*/u.exec(line)?.[0] ?? "";
    if (leadingSpaces.length >= prefix.length) return line;
    return prefix + line.slice(leadingSpaces.length);
  }
  // Blockquote prefix (may include trailing spaces).
  const quoteOnly = prefix.trimEnd();
  if (line.startsWith(quoteOnly)) {
    const rest = line.slice(quoteOnly.length).replace(/^[ \t]*/u, "");
    return `${prefix}${rest}`;
  }
  return `${prefix}${line}`;
}

function formatDisplayMathBlock(
  rawInner: string,
  beforeOpen: string,
  afterClose: string,
  delim = "$$",
): { prefix: string; body: string; suffix: string; consumeTrailingSpaces: number } {
  const containerPrefix = lineContinuationPrefix(beforeOpen);
  const openHasProseBefore = !CONTAINER_ONLY_RE.test(beforeOpen);
  const closeHasProseAfter = afterClose.trim().length > 0;

  // Strip leading/trailing empty fence-adjacent lines while keeping inner content intact.
  const normalized = rawInner.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && CONTAINER_ONLY_RE.test(lines[0])) {
    lines.shift();
  }
  while (lines.length > 0 && CONTAINER_ONLY_RE.test(lines[lines.length - 1])) {
    lines.pop();
  }

  // Trim trailing whitespace on the last line and leading whitespace on the first line
  // that came from inline placement like `$$ x + 1 $$`.
  if (lines.length === 1) {
    lines[0] = lines[0].trim();
  } else if (lines.length > 1) {
    lines[0] = lines[0].replace(/^[ \t]+/u, "");
    lines[lines.length - 1] = lines[lines.length - 1].replace(/[ \t]+$/u, "");
  }

  const indentedBody = lines
    .map((line) => ensureLinePrefix(line, containerPrefix))
    .join("\n");

  const openPrefix = openHasProseBefore ? `\n${containerPrefix}` : "";
  const closeSuffix = closeHasProseAfter ? `\n${containerPrefix}` : "";
  const consumeTrailingSpaces = closeHasProseAfter
    ? (/^[ \t]*/u.exec(afterClose)?.[0].length ?? 0)
    : 0;

  return {
    prefix: openPrefix,
    body: `${delim}\n${indentedBody}\n${containerPrefix}${delim}`,
    suffix: closeSuffix,
    consumeTrailingSpaces,
  };
}

interface Segment {
  readonly isCode: boolean;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Split markdown into verbatim code segments (fenced code blocks and inline
 * code spans) and prose segments, converting explicit ` ```latex|tex|math `
 * fences to canonical display math blocks along the way.
 */
function splitProtectedCodeSegments(markdown: string): {
  source: string;
  segments: Segment[];
} {
  // First pass: walk lines to detect fenced code blocks (preserving outer fences
  // such as ```` ```markdown ```` verbatim) and convert standalone math fences.
  const outParts: string[] = [];
  const rawSegments: Array<{ isCode: boolean; text: string }> = [];
  const len = markdown.length;
  let pos = 0;
  let textBufStart = 0;

  const flushText = (end: number) => {
    if (end > textBufStart) {
      const slice = markdown.slice(textBufStart, end);
      outParts.push(slice);
      rawSegments.push({ isCode: false, text: slice });
    }
  };

  while (pos < len) {
    const lineEndIdx = markdown.indexOf("\n", pos);
    const nextLinePos = lineEndIdx < 0 ? len : lineEndIdx + 1;
    const line = markdown.slice(pos, lineEndIdx < 0 ? len : lineEndIdx).replace(/\r$/u, "");
    const fenceMatch = /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})([^\n]*)$/u.exec(line);
    if (fenceMatch) {
      const prefix = fenceMatch[1];
      const fence = fenceMatch[2];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const info = fenceMatch[3].trim();
      const closeRe = new RegExp(
        `^[ \\t]*(?:>[ \\t]*)*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}[ \\t]*$`,
        "u",
      );

      // Scan forward for matching closing fence.
      let scan = nextLinePos;
      let closeLineStart = -1;
      let closeAfterLine = len;
      while (scan < len) {
        const sEnd = markdown.indexOf("\n", scan);
        const sNext = sEnd < 0 ? len : sEnd + 1;
        const sLine = markdown.slice(scan, sEnd < 0 ? len : sEnd).replace(/\r$/u, "");
        if (closeRe.test(sLine)) {
          closeLineStart = scan;
          closeAfterLine = sEnd < 0 ? len : sEnd;
          break;
        }
        scan = sNext;
      }

      flushText(pos);

      const isMathFence =
        closeLineStart >= 0 &&
        fenceChar === "`" &&
        fenceLen === 3 &&
        /^(?:latex|tex|math)$/iu.test(info);

      if (isMathFence) {
        const innerRaw = markdown.slice(nextLinePos, closeLineStart).replace(/\r?\n$/u, "");
        const trimmed = innerRaw.trim();
        const wrapped =
          trimmed.match(/^\\\(([\s\S]*)\\\)$/u) ??
          trimmed.match(/^\\\[([\s\S]*)\\\]$/u) ??
          trimmed.match(/^\$\$([\s\S]*)\$\$$/u);
        const expr = (wrapped?.[1] ?? trimmed).trim();
        const bodyLines = expr.split(/\r?\n/u).map((l) => ensureLinePrefix(l, prefix));
        const replacement = `${prefix}$$\n${bodyLines.join("\n")}\n${prefix}$$`;
        outParts.push(replacement);
        // Mark as already-normalized so the math pass leaves it untouched.
        rawSegments.push({ isCode: true, text: replacement });
        pos = closeAfterLine;
        textBufStart = pos;
        continue;
      }

      // Non-math fenced code block (closed or streaming unclosed): protect verbatim.
      const fenceEnd = closeLineStart >= 0 ? closeAfterLine : len;
      const block = markdown.slice(pos, fenceEnd);
      outParts.push(block);
      rawSegments.push({ isCode: true, text: block });
      pos = fenceEnd;
      textBufStart = pos;
      continue;
    }
    pos = nextLinePos;
  }
  flushText(len);

  // Second pass: split inline code spans (`...`, ``...``, etc.) inside prose segments.
  const source = outParts.join("");
  const segments: Segment[] = [];
  let offset = 0;

  for (const seg of rawSegments) {
    if (seg.isCode) {
      segments.push({
        isCode: true,
        text: seg.text,
        start: offset,
        end: offset + seg.text.length,
      });
      offset += seg.text.length;
      continue;
    }

    const s = seg.text;
    let i = 0;
    let plainStart = 0;
    while (i < s.length) {
      if (s[i] === "`" && !isEscaped(s, i)) {
        let tickCount = 1;
        while (i + tickCount < s.length && s[i + tickCount] === "`") {
          tickCount += 1;
        }
        const closing = "`".repeat(tickCount);
        let search = i + tickCount;
        let closeIdx = -1;
        while (search < s.length) {
          const candidate = s.indexOf(closing, search);
          if (candidate < 0) break;
          // Ensure exact backtick run length (CommonMark code span rule).
          const beforeTick = candidate > 0 && s[candidate - 1] === "`";
          const afterTick =
            candidate + tickCount < s.length && s[candidate + tickCount] === "`";
          if (!beforeTick && !afterTick) {
            // Keep inline code detection within the same paragraph (no blank line).
            const between = s.slice(i + tickCount, candidate);
            if (!/\r?\n[ \t]*\r?\n/u.test(between)) {
              closeIdx = candidate;
            }
            break;
          }
          search = candidate + 1;
        }
        if (closeIdx >= 0) {
          if (i > plainStart) {
            segments.push({
              isCode: false,
              text: s.slice(plainStart, i),
              start: offset + plainStart,
              end: offset + i,
            });
          }
          const spanEnd = closeIdx + tickCount;
          segments.push({
            isCode: true,
            text: s.slice(i, spanEnd),
            start: offset + i,
            end: offset + spanEnd,
          });
          i = spanEnd;
          plainStart = spanEnd;
          continue;
        }
        i += tickCount;
        continue;
      }
      i += 1;
    }
    if (plainStart < s.length) {
      segments.push({
        isCode: false,
        text: s.slice(plainStart),
        start: offset + plainStart,
        end: offset + s.length,
      });
    }
    offset += s.length;
  }

  return { source, segments };
}

/**
 * Count unescaped `$$` delimiters and unmatched `\[`/`\]` display-math fences
 * outside code blocks and inline code spans. Used by `IncrementalMarkdownParser`
 * to avoid splitting an open multi-line display math block across frozen chunks.
 */
export function hasUnclosedDisplayMath(markdown: string): boolean {
  if (!markdown.includes("$$") && !markdown.includes("\\[")) return false;
  const { source, segments } = splitProtectedCodeSegments(markdown);
  let inDoubleDollar = false;
  let bracketDepth = 0;

  for (const seg of segments) {
    if (seg.isCode) continue;
    const text = seg.text;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "$" && text[i + 1] === "$" && !isEscaped(source, seg.start + i)) {
        let run = 2;
        while (text[i + run] === "$") run += 1;
        if (!inDoubleDollar) {
          inDoubleDollar = true;
        } else {
          inDoubleDollar = false;
        }
        i += run - 1;
        continue;
      }
      if (!inDoubleDollar && ch === "\\" && !isEscaped(source, seg.start + i)) {
        if (text[i + 1] === "[") {
          bracketDepth += 1;
          i += 1;
        } else if (text[i + 1] === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
          i += 1;
        }
      }
    }
  }
  return inDoubleDollar || bracketDepth > 0;
}

export function normalizeLatexDelimiters(markdown: string): string {
  if (
    !markdown.includes("$") &&
    !markdown.includes("\\[") &&
    !markdown.includes("\\(") &&
    !/```(?:latex|tex|math)/iu.test(markdown)
  ) {
    return markdown;
  }

  const { source, segments } = splitProtectedCodeSegments(markdown);

  // Build a boolean lookup table of code character offsets so math scans can
  // cross inline code safely (never matching a delimiter inside code).
  const isCodeChar = new Uint8Array(source.length);
  for (const seg of segments) {
    if (seg.isCode) {
      isCodeChar.fill(1, seg.start, seg.end);
    }
  }

  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let emitStart = 0;

  const flush = (end: number) => {
    if (end > emitStart) out.push(source.slice(emitStart, end));
  };

  const findLineStart = (idx: number): number => {
    const nl = source.lastIndexOf("\n", idx - 1);
    return nl < 0 ? 0 : nl + 1;
  };

  const findLineEnd = (idx: number): number => {
    const nl = source.indexOf("\n", idx);
    return nl < 0 ? len : nl;
  };

  while (i < len) {
    if (isCodeChar[i]) {
      i += 1;
      continue;
    }

    const ch = source[i];

    // 1. TeX inline math: \( ... \)
    if (ch === "\\" && source[i + 1] === "(" && !isEscaped(source, i)) {
      let search = i + 2;
      let closeIdx = -1;
      while (search < len - 1) {
        if (isCodeChar[search]) {
          search += 1;
          continue;
        }
        if (source[search] === "\\" && source[search + 1] === ")" && !isEscaped(source, search)) {
          closeIdx = search;
          break;
        }
        search += 1;
      }
      if (closeIdx >= 0) {
        flush(i);
        const inner = source.slice(i + 2, closeIdx).trim();
        out.push(`$${inner}$`);
        i = closeIdx + 2;
        emitStart = i;
        continue;
      }
    }

    // 2. TeX display math: \[ ... \]
    if (ch === "\\" && source[i + 1] === "[" && !isEscaped(source, i)) {
      let search = i + 2;
      let closeIdx = -1;
      while (search < len - 1) {
        if (isCodeChar[search]) {
          search += 1;
          continue;
        }
        if (source[search] === "\\" && source[search + 1] === "]" && !isEscaped(source, search)) {
          closeIdx = search;
          break;
        }
        search += 1;
      }
      if (closeIdx >= 0) {
        const lineStart = findLineStart(i);
        const beforeOpen = source.slice(lineStart, i);
        const closeEnd = closeIdx + 2;
        const closeLineEnd = findLineEnd(closeEnd);
        const afterClose = source.slice(closeEnd, closeLineEnd).replace(/\r$/u, "");
        const rawInner = source.slice(i + 2, closeIdx);
        flush(i);
        if (
          ATX_HEADING_PREFIX_RE.test(beforeOpen) ||
          (!rawInner.includes("\n") && isTableRowLine(beforeOpen, afterClose))
        ) {
          out.push(`$$${rawInner.trim()}$$`);
          i = closeEnd;
          emitStart = i;
          continue;
        }
        const formatted = formatDisplayMathBlock(rawInner, beforeOpen, afterClose);
        out.push(formatted.prefix, formatted.body, formatted.suffix);
        i = closeEnd + formatted.consumeTrailingSpaces;
        emitStart = i;
        continue;
      }
    }

    // 3. Display math: $$ ... $$ (or longer $$$ ... $$$)
    if (ch === "$" && source[i + 1] === "$" && !isEscaped(source, i)) {
      let delimLen = 2;
      while (i + delimLen < len && source[i + delimLen] === "$") delimLen += 1;
      const delim = "$".repeat(delimLen);
      const openEnd = i + delimLen;

      // Search for matching closing fence of at least delimLen dollars outside code.
      let search = openEnd;
      let closeIdx = -1;
      let closeDelimLen = delimLen;
      while (search < len) {
        if (isCodeChar[search]) {
          search += 1;
          continue;
        }
        if (source[search] === "$" && !isEscaped(source, search)) {
          let run = 1;
          while (search + run < len && source[search + run] === "$") run += 1;
          if (run >= delimLen) {
            closeIdx = search;
            closeDelimLen = run;
            break;
          }
          search += run;
          continue;
        }
        search += 1;
      }

      const lineStart = findLineStart(i);
      const beforeOpen = source.slice(lineStart, i);

      if (closeIdx >= 0) {
        const closeEnd = closeIdx + closeDelimLen;
        const closeLineEnd = findLineEnd(closeEnd);
        const afterClose = source.slice(closeEnd, closeLineEnd).replace(/\r$/u, "");
        const rawInner = source.slice(openEnd, closeIdx);

        if (
          !rawInner.trim() ||
          ATX_HEADING_PREFIX_RE.test(beforeOpen) ||
          (!rawInner.includes("\n") && isTableRowLine(beforeOpen, afterClose))
        ) {
          i = closeEnd;
          continue;
        }

        // Fast-path: already in canonical `$$\n...\n$$` form with nothing on fence lines.
        const openHasProseBefore = !CONTAINER_ONLY_RE.test(beforeOpen);
        const closeHasProseAfter = afterClose.trim().length > 0;
        const alreadyCanonical =
          !openHasProseBefore &&
          !closeHasProseAfter &&
          /^[ \t]*\r?\n/u.test(rawInner) &&
          /\r?\n[ \t]*(?:>[ \t]*)*$/u.test(rawInner);

        if (alreadyCanonical) {
          i = closeEnd;
          continue;
        }

        flush(i);
        const formatted = formatDisplayMathBlock(rawInner, beforeOpen, afterClose, delim);
        out.push(formatted.prefix, formatted.body, formatted.suffix);
        i = closeEnd + formatted.consumeTrailingSpaces;
        emitStart = i;
        continue;
      }

      // Unclosed $$ (e.g. actively streaming `$$\begin{aligned}\n...`):
      // Split content off the opening fence line so remark-math never treats it as fence meta.
      const openLineEnd = findLineEnd(openEnd);
      const afterOpenOnLine = source.slice(openEnd, openLineEnd).replace(/\r$/u, "");
      if (!ATX_HEADING_PREFIX_RE.test(beforeOpen)) {
        const containerPrefix = lineContinuationPrefix(beforeOpen);
        const openHasProseBefore = !CONTAINER_ONLY_RE.test(beforeOpen);
        const hasContentAfterOpen = afterOpenOnLine.trim().length > 0;
        if (openHasProseBefore || hasContentAfterOpen) {
          flush(i);
          if (openHasProseBefore) {
            out.push(`\n${containerPrefix}`);
          }
          out.push(delim);
          if (hasContentAfterOpen) {
            const leadingSpaces = /^[ \t]*/u.exec(afterOpenOnLine)?.[0].length ?? 0;
            out.push(`\n${containerPrefix}`);
            i = openEnd + leadingSpaces;
          } else {
            i = openEnd;
          }
          emitStart = i;
          continue;
        }
      }
      i = openEnd;
      continue;
    }

    // 4. Single `$ ... $` wrapping display-only environments (`\begin{align}`, etc.)
    // or standalone multi-line `\begin{...}...\end{...}` blocks.
    if (
      ch === "$" &&
      source[i + 1] !== "$" &&
      (i === 0 || source[i - 1] !== "$") &&
      !isEscaped(source, i)
    ) {
      let search = i + 1;
      let closeIdx = -1;
      while (search < len) {
        if (isCodeChar[search]) {
          search += 1;
          continue;
        }
        // Single-$ math spans do not cross blank lines.
        if (
          source[search] === "\n" &&
          (source[search + 1] === "\n" ||
            (source[search + 1] === "\r" && source[search + 2] === "\n"))
        ) {
          break;
        }
        if (source[search] === "$" && !isEscaped(source, search)) {
          if (source[search + 1] === "$") {
            // Hit a `$$` before a matching single `$` -> abort single-$ scan.
            break;
          }
          closeIdx = search;
          break;
        }
        search += 1;
      }

      if (closeIdx > i + 1) {
        const rawInner = source.slice(i + 1, closeIdx);
        const trimmedInner = rawInner.trim();
        const looksLikeEnv =
          trimmedInner.startsWith("\\begin{") && trimmedInner.endsWith("}");

        if (looksLikeEnv) {
          const lineStart = findLineStart(i);
          const beforeOpen = source.slice(lineStart, i);
          const closeEnd = closeIdx + 1;
          const closeLineEnd = findLineEnd(closeEnd);
          const afterClose = source.slice(closeEnd, closeLineEnd).replace(/\r$/u, "");

          const isDisplayOnlyEnv = DISPLAY_ONLY_ENV_RE.test(trimmedInner);
          const isStandaloneMultilineEnv =
            rawInner.includes("\n") &&
            ANY_LATEX_ENV_RE.test(trimmedInner) &&
            CONTAINER_ONLY_RE.test(beforeOpen) &&
            afterClose.trim().length === 0;

          if (
            (isDisplayOnlyEnv || isStandaloneMultilineEnv) &&
            !ATX_HEADING_PREFIX_RE.test(beforeOpen) &&
            (!rawInner.includes("\n") ? !isTableRowLine(beforeOpen, afterClose) : true)
          ) {
            flush(i);
            const formatted = formatDisplayMathBlock(rawInner, beforeOpen, afterClose, "$$");
            out.push(formatted.prefix, formatted.body, formatted.suffix);
            i = closeEnd + formatted.consumeTrailingSpaces;
            emitStart = i;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  flush(len);
  return out.join("");
}
