import React from 'react';
import { CopyButton } from './CopyButton';

function renderInline(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\))/g;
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
          className="px-1.5 py-0.5 rounded bg-subtle border border-line font-mono text-[12px] text-ink"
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
}

export const MarkdownContent: React.FC<MarkdownContentProps> = ({ content, className = '' }) => {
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
      const code = codeLines.join('\n');
      blocks.push(
        <div
          key={blockKey++}
          className="rounded-lg border border-line bg-terminal text-terminal-ink overflow-hidden my-2"
        >
          <div className="px-3 py-1.5 border-b border-white/10 flex items-center justify-between text-[11px] text-zinc-400">
            <span className="font-mono">{lang || 'code'}</span>
            <CopyButton text={code} label="复制" />
          </div>
          <pre className="p-3 text-xs font-mono overflow-x-auto whitespace-pre leading-relaxed">
            {code}
          </pre>
        </div>,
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
      blocks.push(<hr key={blockKey++} className="border-line my-3" />);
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
        <div key={blockKey++} className="my-2.5 overflow-x-auto rounded-lg border border-line bg-surface">
          <table className="w-full text-xs text-left border-collapse">
            <thead className="bg-subtle border-b border-line text-ink-secondary">
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx} className="px-3 py-2 font-semibold whitespace-nowrap border-r last:border-r-0 border-line">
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
                      className="px-3 py-2 text-ink-secondary border-r last:border-r-0 border-line break-words max-w-[360px]"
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
      const cls =
        level === 1
          ? 'text-base font-bold text-ink mt-3 mb-1.5'
          : level === 2
            ? 'text-sm font-bold text-ink mt-2.5 mb-1'
            : 'text-xs font-semibold text-ink mt-2 mb-1';
      blocks.push(
        <div key={blockKey++} className={cls}>
          {renderInline(headingMatch[2])}
        </div>,
      );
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
          className="border-l-2 border-brand/60 pl-3 py-0.5 text-xs text-ink-secondary bg-subtle/40 rounded-r my-1.5 space-y-1"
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
          className={`my-1.5 pl-5 space-y-1 text-sm text-ink-secondary ${ordered ? 'list-decimal' : 'list-disc'}`}
        >
          {items.map((it, idx) => (
            <li key={idx} className="leading-relaxed break-words">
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
    blocks.push(
      <p key={blockKey++} className="text-sm text-ink leading-relaxed break-words whitespace-pre-wrap my-1">
        {renderInline(paraLines.join('\n'))}
      </p>,
    );
  }

  return <div className={`space-y-1 ${className}`}>{blocks}</div>;
};
