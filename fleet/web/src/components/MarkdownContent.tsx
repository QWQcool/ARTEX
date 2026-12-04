import React, { useState } from 'react';
import { ChevronDown, ChevronUp, WrapText } from 'lucide-react';
import { SEVERITY_META, normalizeReportSeverity } from '../reportParser';
import { CopyButton } from './CopyButton';

export function renderInline(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const regex =
    /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <code
          key={keyIdx++}
          className="px-1.5 py-0.5 rounded-md bg-subtle border border-line font-mono text-[12px] text-brand-fg break-all"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if ((raw.startsWith('**') && raw.endsWith('**')) || (raw.startsWith('__') && raw.endsWith('__'))) {
      tokens.push(
        <strong key={keyIdx++} className="font-semibold text-ink">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (match[2] && match[3]) {
      tokens.push(
        <a
          key={keyIdx++}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="text-brand-fg underline underline-offset-2 hover:opacity-80 break-all"
        >
          {match[2]}
        </a>,
      );
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

const CodeBlock: React.FC<{ code: string; lang: string; defaultWrap: boolean }> = ({
  code,
  lang,
  defaultWrap,
}) => {
  const [wrapped, setWrapped] = useState(defaultWrap);
  const lineCount = code.split('\n').length;
  const isLong = lineCount > 14;
  const [expanded, setExpanded] = useState(!isLong);

  return (
    <div className="rounded-xl border border-zinc-800/90 bg-zinc-950 text-zinc-100 overflow-hidden my-3">
      <div className="px-3 py-1.5 bg-zinc-900/90 border-b border-zinc-800 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-zinc-300 font-medium">{lang || 'code'}</span>
          <span className="text-zinc-500">· {lineCount} 行</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setWrapped((v) => !v)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/5 hover:bg-white/15 border border-white/10 text-zinc-300 transition-colors"
            title={wrapped ? '切换为横向滚动' : '切换为自动换行'}
          >
            <WrapText className="w-3 h-3" />
            <span>{wrapped ? '已换行' : '不换行'}</span>
          </button>
          {isLong && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded bg-white/5 hover:bg-white/15 border border-white/10 text-zinc-300 transition-colors"
            >
              {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              <span>{expanded ? '收起' : '展开'}</span>
            </button>
          )}
          <CopyButton
            text={code}
            label="复制"
            className="!bg-white/10 hover:!bg-white/20 !border-white/15 !text-zinc-200 !px-2 !py-0.5 !text-[11px]"
          />
        </div>
      </div>
      <pre
        className={`p-3.5 text-[12.5px] font-mono leading-6 text-zinc-100 ${
          !expanded && isLong ? 'max-h-72 overflow-y-auto' : ''
        } ${wrapped ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto'}`}
      >
        {code}
      </pre>
      {isLong && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="w-full py-1.5 text-[11px] text-zinc-400 hover:text-zinc-200 bg-zinc-900/70 border-t border-zinc-800/80 transition-colors"
        >
          展开完整代码 ({lineCount} 行)
        </button>
      )}
    </div>
  );
};

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*(:?-{2,}:?\s*\|?)?$/.test(trimmed);
}

interface MarkdownContentProps {
  content: string;
  className?: string;
  defaultWrapCode?: boolean;
}

export const MarkdownContent: React.FC<MarkdownContentProps> = ({
  content,
  className = '',
  defaultWrapCode = true,
}) => {
  if (!content) return null;

  const blocks: React.ReactNode[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <CodeBlock key={blockKey++} code={codeLines.join('\n')} lang={lang} defaultWrap={defaultWrapCode} />,
      );
      continue;
    }

    // Blank line
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      blocks.push(<hr key={blockKey++} className="border-line my-4" />);
      i++;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={blockKey++} className="my-3 overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-xs text-left border-collapse">
            <thead className="bg-subtle border-b border-line text-ink-secondary">
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx} className="px-3.5 py-2.5 font-semibold whitespace-nowrap border-r last:border-r-0 border-line">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r, rIdx) => (
                <tr key={rIdx} className="hover:bg-subtle/60 align-top">
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-3.5 py-2.5 text-ink-secondary border-r last:border-r-0 border-line break-words max-w-[380px] leading-relaxed"
                    >
                      {renderInline(r[cIdx] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      if (level === 1) {
        blocks.push(
          <h1
            key={blockKey++}
            className="text-xl font-bold text-ink tracking-tight pb-2.5 mb-3 mt-4 first:mt-0 border-b border-line break-words leading-snug"
          >
            {renderInline(text)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={blockKey++}
            className="text-base font-bold text-ink mt-6 mb-2.5 pl-3 border-l-[3px] border-brand-fg break-words"
          >
            {renderInline(text)}
          </h2>,
        );
      } else if (level === 3) {
        const sevMatch = /^(?:(\d+\.\s*))?\[([A-Za-z]+)\]\s*(.+)$/.exec(text);
        if (sevMatch) {
          const sev = normalizeReportSeverity(sevMatch[2]);
          const meta = SEVERITY_META[sev];
          blocks.push(
            <h3
              key={blockKey++}
              className="text-[15px] font-semibold text-ink mt-5 mb-2 flex flex-wrap items-center gap-2 break-words"
            >
              {sevMatch[1] && <span className="font-mono text-xs text-ink-muted">{sevMatch[1].trim()}</span>}
              <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold shrink-0 ${meta.badgeCls}`}>
                {sevMatch[2].toUpperCase()}
              </span>
              <span>{renderInline(sevMatch[3])}</span>
            </h3>,
          );
        } else {
          blocks.push(
            <h3 key={blockKey++} className="text-[15px] font-semibold text-ink mt-5 mb-2 break-words">
              {renderInline(text)}
            </h3>,
          );
        }
      } else {
        blocks.push(
          <h4 key={blockKey++} className="text-sm font-semibold text-ink mt-3.5 mb-1.5 break-words">
            {renderInline(text)}
          </h4>,
        );
      }
      i++;
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('> ')) {
        quoteLines.push(lines[i].trimStart().slice(2));
        i++;
      }
      blocks.push(
        <blockquote
          key={blockKey++}
          className="border-l-2 border-brand/60 pl-3.5 py-1.5 text-[13px] text-ink-secondary bg-subtle/50 rounded-r-lg my-2 space-y-1 leading-relaxed"
        >
          {quoteLines.map((ql, idx) => (
            <div key={idx}>{renderInline(ql)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered / Ordered List
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''));
        i++;
      }
      const ListTag = ordered ? 'ol' : 'ul';
      blocks.push(
        <ListTag
          key={blockKey++}
          className={`my-2 pl-5 space-y-1.5 text-[13.5px] text-ink-secondary leading-7 ${
            ordered ? 'list-decimal' : 'list-disc'
          }`}
        >
          {items.map((it, idx) => (
            <li key={idx} className="break-words">
              {renderInline(it)}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    // Paragraph (stop at next special block)
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trimStart().startsWith('```') &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith('> ') &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const paraText = paraLines.join('\n').trim();
    if (/^_[^_]+_$/.test(paraText)) {
      blocks.push(
        <p key={blockKey++} className="text-[13.5px] italic text-ink-muted leading-7 my-2 break-words">
          {paraText.slice(1, -1)}
        </p>,
      );
    } else {
      blocks.push(
        <p key={blockKey++} className="text-[13.5px] text-ink-secondary leading-7 break-words whitespace-pre-wrap my-2">
          {renderInline(paraText)}
        </p>,
      );
    }
  }

  return <div className={`space-y-1.5 ${className}`}>{blocks}</div>;
};

