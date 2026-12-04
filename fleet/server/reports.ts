import type { TaskReportRecord } from './types.js';

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeReportFilePart(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'report';
  return cleaned.slice(0, 48);
}

function truncateUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/** Build an uncompressed POSIX ustar `.tar` archive containing UTF-8 files without external deps. */
export function buildMarkdownTarArchive(files: Array<{ name: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  const usedNames = new Set<string>();
  const mtimeOctal = Math.floor(Date.now() / 1000)
    .toString(8)
    .padStart(11, '0');

  for (const item of files) {
    let rawName = item.name.replace(/^[/\\]+/, '').replace(/\.\.[/\\]/g, '') || 'report.md';
    if (usedNames.has(rawName)) {
      const extIdx = rawName.lastIndexOf('.');
      const stem = extIdx > 0 ? rawName.slice(0, extIdx) : rawName;
      const ext = extIdx > 0 ? rawName.slice(extIdx) : '';
      let seq = 2;
      while (usedNames.has(`${stem}-${seq}${ext}`)) seq += 1;
      rawName = `${stem}-${seq}${ext}`;
    }
    usedNames.add(rawName);

    const safeName = truncateUtf8(rawName, 99);
    const body = Buffer.from(item.content, 'utf8');
    const header = Buffer.alloc(512, 0);

    header.write(safeName, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${mtimeOctal}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // Checksum placeholder spaces
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i];
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const remainder = body.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  // Two zero-filled 512-byte EOF trailer blocks.
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

export function renderCombinedReportsMarkdown(
  reports: TaskReportRecord[],
  generatedAt: string,
): string {
  const lines: string[] = [
    '# ARTEX 集群任务报告汇总',
    '',
    `- 生成时间：${generatedAt}`,
    `- 报告数量：${reports.length}`,
    '',
  ];

  for (const r of reports) {
    lines.push('---', '');
    lines.push(`## [${r.node_name || r.node_id}] #${r.task_id} ${r.task_name || ''}`.trim());
    lines.push(
      `- 状态：\`${r.task_status || '-'}\` · 漏洞数：\`${r.findings_count}\` · 拉取时间：\`${r.fetched_at || '-'}\``,
    );
    lines.push('');
    lines.push(r.markdown || '_暂无报告内容_');
    lines.push('');
  }

  return lines.join('\n');
}

function renderBasicMarkdownHtml(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().startsWith('```')) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      closeList();
      const level = Math.min(6, (trimmed.match(/^#+/) || ['#'])[0].length);
      const text = trimmed.replace(/^#{1,6}\s+/, '');
      out.push(`<h${level}>${escapeHtml(text)}</h${level}>`);
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeList();
      out.push('<hr />');
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${escapeHtml(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${escapeHtml(line)}</p>`);
  }
  closeList();
  if (inCode && codeLines.length > 0) {
    out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  return out.join('\n');
}

export function renderCombinedReportsHtml(
  reports: TaskReportRecord[],
  generatedAt: string,
): string {
  const sections = reports
    .map((r) => {
      const title = `[${r.node_name || r.node_id}] #${r.task_id} ${r.task_name || ''}`.trim();
      return `<section class="report-card">
  <div class="report-head">
    <h2>${escapeHtml(title)}</h2>
    <div class="meta">状态: <code>${escapeHtml(r.task_status || '-')}</code> · 漏洞数: <code>${escapeHtml(r.findings_count)}</code> · 拉取时间: <code>${escapeHtml(r.fetched_at || '-')}</code></div>
  </div>
  <article class="report-body">${renderBasicMarkdownHtml(r.markdown || '暂无报告内容')}</article>
</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>ARTEX 集群任务报告汇总</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #e4e4e7; margin: 32px; line-height: 1.6; }
  .header { margin-bottom: 24px; border-bottom: 1px solid #27272a; padding-bottom: 12px; }
  .header h1 { margin: 0 0 6px; font-size: 20px; }
  .meta { font-size: 12px; color: #a1a1aa; }
  .report-card { background: #18181b; border: 1px solid #27272a; border-radius: 10px; padding: 18px 22px; margin-bottom: 20px; }
  .report-head { border-bottom: 1px solid #27272a; padding-bottom: 10px; margin-bottom: 14px; }
  .report-head h2 { margin: 0 0 4px; font-size: 16px; color: #fafafa; }
  .report-body h1, .report-body h2, .report-body h3 { color: #fafafa; margin: 14px 0 8px; }
  .report-body p, .report-body li { font-size: 13px; color: #d4d4d8; }
  pre { background: #09090b; border: 1px solid #27272a; border-radius: 6px; padding: 12px; overflow-x: auto; font-size: 12px; }
  code { font-family: ui-monospace, monospace; color: #c4b5fd; }
  hr { border: 0; border-top: 1px solid #27272a; margin: 14px 0; }
</style>
</head>
<body>
  <div class="header">
    <h1>ARTEX 集群任务报告汇总</h1>
    <div class="meta">生成时间：${escapeHtml(generatedAt)} · 报告数：${escapeHtml(reports.length)}</div>
  </div>
  ${sections || '<p class="meta">暂无缓存报告</p>'}
</body>
</html>`;
}
