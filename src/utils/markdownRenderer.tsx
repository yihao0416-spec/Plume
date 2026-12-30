import React from "react";
import {
  detectLanguage,
  tokenClassName,
  tokenizeLine,
} from "./syntaxHighlight";

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches `code`, **bold**, *italic*, [label](url)
  const regex =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const full = match[0];
    const key = `${keyPrefix}-in-${idx++}`;
    if (full.startsWith("`") && full.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="plume-code-font rounded px-1 py-0.5 text-[12px] bg-[var(--bg-hover)] text-[var(--accent)]"
        >
          {full.slice(1, -1)}
        </code>
      );
    } else if (full.startsWith("**") && full.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--text-primary)]">
          {full.slice(2, -2)}
        </strong>
      );
    } else if (full.startsWith("*") && full.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {full.slice(1, -1)}
        </em>
      );
    } else if (full.startsWith("[")) {
      const label = match[2] ?? "";
      const href = match[3] ?? "";
      const safeHref =
        href.startsWith("http://") ||
        href.startsWith("https://") ||
        href.startsWith("mailto:")
          ? href
          : undefined;
      nodes.push(
        <a
          key={key}
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--accent)] underline decoration-1 underline-offset-2 hover:opacity-80"
        >
          {label}
        </a>
      );
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export const SafeMarkdownView: React.FC<{ content: string }> = React.memo(
  ({ content }) => {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const blocks: React.ReactNode[] = [];
    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = line.match(/^```(\w*)/);
      if (fenceMatch) {
        const langHint = fenceMatch[1] || "plain";
        const lang = detectLanguage(langHint);
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing fence
        const k = `b-${blockKey++}`;
        blocks.push(
          <pre
            key={k}
            className="plume-code-font my-2 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3 text-[12px] leading-relaxed"
          >
            <code>
              {codeLines.map((cl, ci) => (
                <div key={ci}>
                  {tokenizeLine(cl, lang).map((tok, ti) => (
                    <span key={ti} className={tokenClassName(tok.kind)}>
                      {tok.text}
                    </span>
                  ))}
                  {cl === "" ? "\n" : null}
                </div>
              ))}
            </code>
          </pre>
        );
        continue;
      }

      // Headings
      const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const text = headingMatch[2];
        const k = `b-${blockKey++}`;
        const cls =
          level === 1
            ? "text-lg font-semibold mt-4 mb-2 pb-1 border-b border-[var(--border-subtle)]"
            : level === 2
              ? "text-base font-semibold mt-3.5 mb-1.5"
              : "text-sm font-semibold mt-3 mb-1";
        blocks.push(
          <div key={k} className={cls}>
            {renderInline(text, k)}
          </div>
        );
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
        blocks.push(
          <hr
            key={`b-${blockKey++}`}
            className="my-3 border-t border-[var(--border-subtle)]"
          />
        );
        i++;
        continue;
      }

      // Blockquote
      if (line.startsWith(">")) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i].startsWith(">")) {
          quoteLines.push(lines[i].replace(/^>\s?/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        blocks.push(
          <blockquote
            key={k}
            className="my-2 border-l-2 border-[var(--accent)] pl-3 text-[var(--text-secondary)]"
          >
            {quoteLines.map((ql, qi) => (
              <p key={qi} className="my-0.5">
                {renderInline(ql, `${k}-${qi}`)}
              </p>
            ))}
          </blockquote>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        blocks.push(
          <ul key={k} className="my-1.5 list-disc pl-5 space-y-0.5">
            {items.map((it, idx) => (
              <li key={idx}>{renderInline(it, `${k}-${idx}`)}</li>
            ))}
          </ul>
        );
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        blocks.push(
          <ol key={k} className="my-1.5 list-decimal pl-5 space-y-0.5">
            {items.map((it, idx) => (
              <li key={idx}>{renderInline(it, `${k}-${idx}`)}</li>
            ))}
          </ol>
        );
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const paraLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].startsWith("```") &&
        !/^(#{1,6})\s+/.test(lines[i]) &&
        !lines[i].startsWith(">") &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <p key={k} className="my-1.5 leading-relaxed text-[var(--text-primary)]">
          {renderInline(paraLines.join(" "), k)}
        </p>
      );
    }

    return <div className="text-[13px] select-text break-words">{blocks}</div>;
  }
);

SafeMarkdownView.displayName = "SafeMarkdownView";
