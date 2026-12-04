import net from 'node:net';
import zlib from 'node:zlib';
import { inferTaskScope } from './phase3.js';
import type {
  AttachmentScopeItem,
  AttachmentScopeParseResult,
  ScopeKindMode,
} from './types.js';

const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;

const IGNORED_XML_HOSTS = new Set([
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  'www.w3.org',
  'purl.org',
  'ns.adobe.com',
  'open-xml.org',
  'example.org',
]);

const NON_TLD_EXTENSIONS = new Set([
  'xlsx', 'xlsm', 'xls', 'csv', 'tsv', 'pdf', 'doc', 'docx', 'ppt', 'pptx',
  'txt', 'md', 'log', 'rtf', 'odt', 'ods',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tiff',
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz',
  'xml', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'rels',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'html', 'htm',
  'php', 'jsp', 'asp', 'aspx', 'py', 'go', 'java', 'rb', 'rs', 'c', 'cpp', 'h',
  'sh', 'bat', 'ps1', 'exe', 'dll', 'so', 'dylib', 'bin', 'dat', 'sql', 'db', 'sqlite',
]);

/** Minimal, zero-dependency ZIP reader supporting Store (0) and Deflate (8) entries. */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  if (buf.length < 22) {
    throw new Error('File too small to be a ZIP archive');
  }

  // Locate End of Central Directory (0x06054b50) scanning backward from end
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP End-of-Central-Directory record not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error('ZIP Central Directory exceeds buffer length');
  }

  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let count = 0;

  while (ptr + 46 <= cdEnd && count < totalEntries) {
    if (entries.size >= MAX_ZIP_ENTRIES) break;
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Invalid ZIP Central Directory header');
    }

    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const fileName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;
    count++;

    if (!fileName || fileName.endsWith('/')) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < 0 || dataEnd > buf.length || dataEnd < dataStart) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    if (method === 0) {
      entries.set(fileName, Buffer.from(rawSlice));
    } else if (method === 8) {
      try {
        const inflated = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
        entries.set(fileName, inflated);
      } catch {
        // skip corrupted compressed entry cleanly
      }
    }
  }

  return entries;
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function extractTextTags(xmlChunk: string): string {
  const parts: string[] = [];
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xmlChunk)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join('');
}

/** Extract all cell strings, inline strings, numeric/formula values, and hyperlinks from an .xlsx buffer. */
export function extractTextTokensFromXlsx(buf: Buffer): string[] {
  const zip = readZipEntries(buf);
  const byLowerName = new Map<string, Buffer>();
  for (const [k, v] of zip.entries()) {
    byLowerName.set(k.replace(/\\/g, '/').toLowerCase(), v);
  }

  // Shared strings table
  const sharedStrings: string[] = [];
  const ssBuf = byLowerName.get('xl/sharedstrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi;
    let m: RegExpExecArray | null;
    while ((m = siRe.exec(ssXml)) !== null) {
      sharedStrings.push(extractTextTags(m[1]).trim());
    }
  }

  const tokens: string[] = [];
  for (const s of sharedStrings) {
    if (s) tokens.push(s);
  }

  for (const [name, content] of byLowerName.entries()) {
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) {
      const xml = content.toString('utf8');
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(xml)) !== null) {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const typeMatch = /\bt\s*=\s*["']([^"']+)["']/i.exec(attrs);
        const cellType = typeMatch ? typeMatch[1] : '';

        const formulaMatch = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/i.exec(body);
        if (formulaMatch?.[1] && /https?:\/\//i.test(formulaMatch[1])) {
          tokens.push(decodeXmlEntities(formulaMatch[1]).trim());
        }

        if (cellType === 'inlineStr' || /<is\b/i.test(body)) {
          const val = extractTextTags(body).trim();
          if (val) tokens.push(val);
          continue;
        }

        const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(body);
        if (!vMatch) continue;
        const rawVal = decodeXmlEntities(vMatch[1]).trim();
        if (!rawVal) continue;

        if (cellType === 's') {
          const idx = Number.parseInt(rawVal, 10);
          if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
            if (sharedStrings[idx]) tokens.push(sharedStrings[idx]);
          }
        } else {
          tokens.push(rawVal);
        }
      }
    } else if (/^xl\/worksheets\/_rels\/[^/]+\.xml\.rels$/i.test(name)) {
      const xml = content.toString('utf8');
      const relRe = /<Relationship\b([^>]*)\/?\s*>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = relRe.exec(xml)) !== null) {
        const attrs = rm[1] || '';
        if (!/hyperlink/i.test(attrs)) continue;
        const targetMatch = /\bTarget\s*=\s*["']([^"']+)["']/i.exec(attrs);
        if (targetMatch?.[1]) {
          tokens.push(decodeXmlEntities(targetMatch[1]).trim());
        }
      }
    }
  }

  return tokens;
}

export function extractScopesFromText(
  texts: string[],
  scopeMode: ScopeKindMode = 'auto',
): { scopes: AttachmentScopeItem[]; sampleTargets: string[]; rawCount: number } {
  const effectiveMode: ScopeKindMode = scopeMode === 'none' ? 'auto' : scopeMode;
  const rawTargets: string[] = [];
  const rawSeen = new Set<string>();

  const pushCandidate = (candidate: string) => {
    const cleaned = candidate.replace(/[.,;:!?)\]}'"`，；。！？、]+$/g, '').trim();
    if (!cleaned || rawSeen.has(cleaned.toLowerCase())) return;
    rawSeen.add(cleaned.toLowerCase());
    rawTargets.push(cleaned);
  };

  for (const chunk of texts) {
    if (!chunk) continue;

    // 1. URLs
    const urlRe = /\bhttps?:\/\/[^\s"'<>()[\]，；。！？、]+/gi;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(chunk)) !== null) {
      try {
        const u = new URL(m[0]);
        if (IGNORED_XML_HOSTS.has(u.hostname.toLowerCase())) continue;
      } catch {
        continue;
      }
      pushCandidate(m[0]);
    }

    // 2. IPv4 CIDRs
    const cidrRe = /\b(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})\b/g;
    while ((m = cidrRe.exec(chunk)) !== null) {
      const ip = m[1];
      const prefix = Number.parseInt(m[2], 10);
      if (net.isIPv4(ip) && prefix >= 0 && prefix <= 32) {
        pushCandidate(`${ip}/${prefix}`);
      }
    }

    // 3. Standalone IPv4 (skip 0.0.0.0 and CIDR prefixes like 10.20.30.0/24)
    const ipRe = /\b(\d{1,3}(?:\.\d{1,3}){3})\b(?!\/\d)/g;
    while ((m = ipRe.exec(chunk)) !== null) {
      const ip = m[1];
      if (ip !== '0.0.0.0' && net.isIPv4(ip)) {
        pushCandidate(ip);
      }
    }

    // 4. Domains (filter out common file extensions & XML namespaces)
    const domainRe = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,15}\b/gi;
    while ((m = domainRe.exec(chunk)) !== null) {
      const dom = m[0].toLowerCase();
      if (IGNORED_XML_HOSTS.has(dom)) continue;
      const tld = dom.slice(dom.lastIndexOf('.') + 1);
      if (NON_TLD_EXTENSIONS.has(tld)) continue;
      pushCandidate(dom);
    }
  }

  const scopeMap = new Map<string, AttachmentScopeItem>();
  for (const raw of rawTargets) {
    const scope = inferTaskScope(raw, effectiveMode);
    if (!scope) continue;
    const key = `${scope.kind}:${scope.value}`;
    if (!scopeMap.has(key)) {
      scopeMap.set(key, scope);
      if (scopeMap.size >= 300) break;
    }
  }

  return {
    scopes: Array.from(scopeMap.values()),
    sampleTargets: rawTargets.slice(0, 8),
    rawCount: rawTargets.length,
  };
}

export function extractScopesFromAttachmentBuffer(
  fileName: string,
  buf: Buffer,
  scopeMode: ScopeKindMode = 'auto',
): AttachmentScopeParseResult {
  const lower = fileName.trim().toLowerCase();
  const isZipMagic = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const isXlsx = lower.endsWith('.xlsx') || lower.endsWith('.xlsm');
  const isTextTable =
    lower.endsWith('.csv') ||
    lower.endsWith('.tsv') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.json') ||
    lower.endsWith('.md') ||
    lower.endsWith('.log');

  if (!isXlsx && !isTextTable && !isZipMagic) {
    return {
      parsed: false,
      scopes: [],
      raw_targets_count: 0,
      sample_targets: [],
      fallback_to_agent: true,
      note: '非 .xlsx/.csv 文本清单格式，将上传原文件交由 Agent 自行读取',
    };
  }

  try {
    const texts = isXlsx || isZipMagic
      ? extractTextTokensFromXlsx(buf)
      : buf.toString('utf8').split(/\r?\n/);

    const extracted = extractScopesFromText(texts, scopeMode);
    if (extracted.scopes.length === 0) {
      return {
        parsed: true,
        scopes: [],
        raw_targets_count: 0,
        sample_targets: [],
        fallback_to_agent: true,
        note: '未在文件中识别出有效域名/IP/CIDR，将上传原文件交由 Agent 自行读取',
      };
    }

    return {
      parsed: true,
      scopes: extracted.scopes,
      raw_targets_count: extracted.rawCount,
      sample_targets: extracted.sampleTargets,
      fallback_to_agent: false,
      note: `已自动解析 ${extracted.scopes.length} 条 Scope`,
    };
  } catch {
    return {
      parsed: false,
      scopes: [],
      raw_targets_count: 0,
      sample_targets: [],
      fallback_to_agent: true,
      note: '表格解析失败（可能已加密或格式特殊），将上传原文件交由 Agent 自行读取',
    };
  }
}

/**
 * Mirrors upstream ARTEX server/goal_gate.go so attachment-driven tasks pass goal_gate cleanly
 * without modifying upstream Go code.
 */
export function ensureGoalPassesArtexGate(
  rawGoal: string,
  uploadedAbsPath: string,
  fileName: string,
): string {
  let goal = (rawGoal || '').trim();
  if (/\[targetless\]/.test(goal)) return goal;

  const hasAnchor = (s: string) =>
    /\bhttps?:\/\/\S+/i.test(s) ||
    /\b[a-z0-9][a-z0-9-]{1,61}\.[a-z]{2,}(:[0-9]+)?(\/\S*)?\b/i.test(s) ||
    /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?\b/.test(s) ||
    /\blocalhost:[0-9]+\b/i.test(s) ||
    /(^|\s)\/[a-z0-9_-]+(\/[a-z0-9_.-]+)+/i.test(s);

  const absAnchor = uploadedAbsPath.startsWith('/') ? uploadedAbsPath : `/work/uploads/${fileName}`;
  if (!hasAnchor(goal)) {
    goal = goal ? `${goal}\n目标清单附件： ${absAnchor}` : `请对附件清单 ${absAnchor} 中的目标开展全面安全评估。`;
  }

  if (Buffer.byteLength(goal, 'utf8') < 80) {
    goal = `${goal} 请使用内置工具读取 ${absAnchor} 获取目标范围，完成授权安全评估并输出可复现的验证证据。`;
  }

  return goal;
}
