import net from 'node:net';
import zlib from 'node:zlib';
import { csvEscape, inferTaskScope } from './phase3.js';
import type {
  AttachmentScopeItem,
  AttachmentScopeParseResult,
  ScopeKindMode,
  TaskCredentialInput,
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
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return input.replace(/&(amp|lt|gt|quot|apos|#x[\da-fA-F]+|#\d+);/g, (_, entity: string) => {
    if (!entity.startsWith('#')) return named[entity];
    const code = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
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
  for (const [name, content] of byLowerName.entries()) {
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) {
      const xml = content.toString('utf8');
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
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

export interface CanonicalAssetTarget {
  key: string;
  display: string;
  scope_kind: 'cidr' | 'ip' | 'subdomain' | 'root_domain';
  scope_value: string;
}

export interface CanonicalExtractResult {
  parsed: boolean;
  targets: CanonicalAssetTarget[];
  scopes: AttachmentScopeItem[];
  rawCount: number;
  note: string;
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStringsTable(byLowerName: Map<string, Buffer>): string[] {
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
  return sharedStrings;
}

function resolveCellValue(attrs: string, body: string, sharedStrings: string[]): string {
  const typeMatch = /\bt\s*=\s*["']([^"']+)["']/i.exec(attrs);
  const cellType = typeMatch ? typeMatch[1] : '';
  if (cellType === 'inlineStr' || /<is\b/i.test(body)) {
    return extractTextTags(body).trim();
  }
  const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(body);
  if (!vMatch) {
    const formulaMatch = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/i.exec(body);
    return formulaMatch?.[1] ? decodeXmlEntities(formulaMatch[1]).trim() : '';
  }
  const rawVal = decodeXmlEntities(vMatch[1]).trim();
  if (!rawVal) return '';
  if (cellType === 's') {
    const idx = Number.parseInt(rawVal, 10);
    return Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? (sharedStrings[idx] || '') : '';
  }
  return rawVal;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let value = '';
  let quoted = false;

  const pushCell = () => {
    currentRow.push(value.trim());
    value = '';
  };
  const pushRow = () => {
    if (currentRow.some((c) => c !== '')) {
      rows.push(currentRow);
    }
    currentRow = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        value += ch;
      }
      continue;
    }
    if (ch === '"' && value === '') {
      quoted = true;
    } else if (ch === ',') {
      pushCell();
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      pushCell();
      pushRow();
    } else if (ch === '\n') {
      pushCell();
      pushRow();
    } else {
      value += ch;
    }
  }
  if (value !== '' || currentRow.length > 0) {
    pushCell();
    pushRow();
  }
  return rows;
}

/** Extract column-aligned 2D rows from an .xlsx/.xlsm, .csv, or .tsv buffer. */
export function extractTableRowsFromBuffer(fileName: string, buf: Buffer): string[][] {
  const lower = fileName.trim().toLowerCase();
  const isZipMagic = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm') || isZipMagic) {
    const zip = readZipEntries(buf);
    const byLowerName = new Map<string, Buffer>();
    for (const [k, v] of zip.entries()) {
      byLowerName.set(k.replace(/\\/g, '/').toLowerCase(), v);
    }
    const sharedStrings = parseSharedStringsTable(byLowerName);
    const sheetNames = Array.from(byLowerName.keys())
      .filter((k) => /^xl\/worksheets\/[^/]+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const rows: string[][] = [];
    for (const name of sheetNames) {
      const xml = byLowerName.get(name)!.toString('utf8');
      const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(xml)) !== null) {
        const rowBody = rm[1];
        const rowCells: string[] = [];
        let fallbackCol = 0;
        const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rowBody)) !== null) {
          const attrs = cm[1] || '';
          const body = cm[2] || '';
          const refMatch = /\br\s*=\s*["']([A-Z]+)\d+["']/i.exec(attrs);
          const colIdx = refMatch ? columnLettersToIndex(refMatch[1]) : fallbackCol;
          fallbackCol = colIdx + 1;
          while (rowCells.length <= colIdx) rowCells.push('');
          rowCells[colIdx] = resolveCellValue(attrs, body, sharedStrings);
        }
        if (rowCells.some((c) => c.trim() !== '')) {
          rows.push(rowCells);
        }
      }
    }
    return rows;
  }

  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (lower.endsWith('.csv')) return parseCsvRows(text);
  if (lower.endsWith('.tsv')) {
    return text
      .split(/\r?\n/)
      .map((line) => line.split('\t').map((c) => c.trim()))
      .filter((r) => r.some((c) => c !== ''));
  }
  return [];
}

const PLACEHOLDER_CRED_RE = /^(?:-+|n\/a|na|none|null|nil|无|空|暂无|\*+)$/i;
const CRED_USER_ALIASES = new Set([
  'username', 'user', 'account', 'login', 'loginuser', 'email', 'uname',
  '用户名', '账号', '帐号', '登录名', '登录账号', '测试账号', '测试用户名',
]);
const CRED_PASS_ALIASES = new Set([
  'password', 'passwd', 'pass', 'pwd', 'secret', 'token', 'cookie', 'apikey',
  '密码', '口令', '测试密码', '登录密码', '凭据',
]);
const CRED_DOMAIN_ALIASES = new Set([
  'domain', 'url', 'target', 'host', 'ip', 'endpoint', 'site', 'asset', 'service',
  '目标', '域名', '网址', '地址', '资产', '站点', '服务',
]);
const CRED_NOTE_ALIASES = new Set([
  'note', 'remark', 'comment', 'role', 'desc', 'description',
  '备注', '说明', '角色', '用途',
]);

function normalizeHeaderToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_:\-()（）/]+/g, '');
}

function normalizeCredentialDomain(raw: string): string {
  const s = raw.trim();
  if (!s || PLACEHOLDER_CRED_RE.test(s)) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return u.port ? `${u.hostname}:${u.port}` : u.hostname;
    } catch {
      return s;
    }
  }
  return canonicalizeAssetTarget(s)?.scope_value || s;
}

/** Extract structured credentials from .xlsx/.csv/.tsv files that declare username & password header columns. */
export function extractCredentialsFromBuffer(fileName: string, buf: Buffer): TaskCredentialInput[] {
  let rows: string[][];
  try {
    rows = extractTableRowsFromBuffer(fileName, buf);
  } catch {
    return [];
  }
  if (rows.length < 2) return [];

  let headerRowIdx = -1;
  let userCol = -1;
  let passCol = -1;
  let domainCol = -1;
  let noteCol = -1;

  for (let r = 0; r < Math.min(5, rows.length); r++) {
    let u = -1;
    let p = -1;
    let d = -1;
    let n = -1;
    rows[r].forEach((cell, idx) => {
      const key = normalizeHeaderToken(cell);
      if (!key) return;
      if (u < 0 && CRED_USER_ALIASES.has(key)) u = idx;
      else if (p < 0 && CRED_PASS_ALIASES.has(key)) p = idx;
      else if (d < 0 && CRED_DOMAIN_ALIASES.has(key)) d = idx;
      else if (n < 0 && CRED_NOTE_ALIASES.has(key)) n = idx;
    });
    if (u >= 0 && p >= 0 && u !== p) {
      headerRowIdx = r;
      userCol = u;
      passCol = p;
      domainCol = d;
      noteCol = n;
      break;
    }
  }
  if (headerRowIdx < 0) return [];

  let fallbackTarget = '';
  try {
    const canon = extractCanonicalTargetsFromBuffer(fileName, buf, 'auto');
    if (canon.targets.length > 0) {
      fallbackTarget = normalizeCredentialDomain(canon.targets[0].display) || canon.targets[0].scope_value;
    }
  } catch {
    // ignore
  }
  if (!fallbackTarget) {
    fallbackTarget = fileName.replace(/\.[^.]+$/, '').trim();
  }

  const out: TaskCredentialInput[] = [];
  const seen = new Set<string>();
  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    const username = (row[userCol] || '').trim();
    const password = (row[passCol] || '').trim();
    if (!username || !password || PLACEHOLDER_CRED_RE.test(username) || PLACEHOLDER_CRED_RE.test(password)) {
      continue;
    }

    let domain = domainCol >= 0 ? normalizeCredentialDomain(row[domainCol] || '') : '';
    if (!domain) {
      for (let c = 0; c < row.length; c++) {
        if (c === userCol || c === passCol || c === noteCol) continue;
        const cand = canonicalizeAssetTarget(row[c] || '');
        if (cand) {
          domain = normalizeCredentialDomain(cand.display) || cand.scope_value;
          break;
        }
      }
    }
    if (!domain) domain = fallbackTarget;

    const rawNote = noteCol >= 0 ? (row[noteCol] || '').trim() : '';
    const note = rawNote && !PLACEHOLDER_CRED_RE.test(rawNote) ? rawNote : '';
    const key = `${domain.toLowerCase()}::${username}::${password}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ domain, username, password, note });
    if (out.length >= 200) break;
  }
  return out;
}

function textTableCells(fileName: string, buf: Buffer): string[] {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (!fileName.endsWith('.csv')) return text.split(/\r?\n/);
  return parseCsvRows(text).flat().filter(Boolean);
}

/** Keep repeated cells so deduplication can report and remove duplicates inside one file. */
function extractRawTargetCandidates(texts: string[]): string[] {
  const rawTargets: string[] = [];

  const pushCandidate = (candidate: string) => {
    const cleaned = candidate.replace(/[.,;:!?)\]}'"`，；。！？、]+$/g, '').trim();
    if (cleaned) rawTargets.push(cleaned);
  };

  for (const chunk of texts) {
    if (!chunk) continue;

    // 1. URLs (strip matched URLs afterwards so embedded hostnames/IPs are not double-counted)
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
    const withoutUrls = chunk.replace(urlRe, ' ');

    // 2. IPv4 CIDRs
    const cidrRe = /\b(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})\b/g;
    while ((m = cidrRe.exec(withoutUrls)) !== null) {
      const ip = m[1];
      const prefix = Number.parseInt(m[2], 10);
      if (net.isIPv4(ip) && prefix >= 0 && prefix <= 32) {
        pushCandidate(`${ip}/${prefix}`);
      }
    }
    const withoutCidrs = withoutUrls.replace(cidrRe, ' ');

    // 3. Standalone IPv4 (skip 0.0.0.0)
    const ipRe = /\b(\d{1,3}(?:\.\d{1,3}){3})\b(?!\/\d)/g;
    while ((m = ipRe.exec(withoutCidrs)) !== null) {
      const ip = m[1];
      if (ip !== '0.0.0.0' && net.isIPv4(ip)) {
        pushCandidate(ip);
      }
    }

    // 4. Domains (filter out emails, common file extensions & XML namespaces)
    const domainRe = /(?<![@.a-z0-9_-])\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,15}\b/gi;
    while ((m = domainRe.exec(withoutCidrs)) !== null) {
      const dom = m[0].toLowerCase();
      if (IGNORED_XML_HOSTS.has(dom)) continue;
      const tld = dom.slice(dom.lastIndexOf('.') + 1);
      if (NON_TLD_EXTENSIONS.has(tld)) continue;
      pushCandidate(dom);
    }
  }

  return rawTargets;
}

export function extractScopesFromText(
  texts: string[],
  scopeMode: ScopeKindMode = 'auto',
): { scopes: AttachmentScopeItem[]; sampleTargets: string[]; rawCount: number } {
  const effectiveMode: ScopeKindMode = scopeMode === 'none' ? 'auto' : scopeMode;
  const rawTargets = [...new Set(extractRawTargetCandidates(texts))];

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

export function canonicalizeAssetTarget(
  raw: string,
  scopeMode: ScopeKindMode = 'auto',
): CanonicalAssetTarget | null {
  const cleaned = (raw || '').replace(/[.,;:!?)\]}'"`，；。！？、]+$/g, '').trim();
  if (!cleaned) return null;

  const effectiveMode: ScopeKindMode = scopeMode === 'none' ? 'auto' : scopeMode;
  const scope = inferTaskScope(cleaned, effectiveMode);
  if (!scope) return null;

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const u = new URL(cleaned);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        const host = u.hostname.toLowerCase();
        const isDefaultPort =
          (u.protocol === 'http:' && u.port === '80') ||
          (u.protocol === 'https:' && u.port === '443');
        const portPart = u.port && !isDefaultPort ? `:${u.port}` : '';
        const pathname = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
        const normUrl = `${u.protocol.toLowerCase()}//${host}${portPart}${pathname}${u.search || ''}`;
        return {
          key: `url:${normUrl}`,
          display: cleaned,
          scope_kind: scope.kind,
          scope_value: scope.value,
        };
      }
    } catch {
      // fall back to scope-based key
    }
  }

  const normalizedKey =
    scope.kind === 'cidr'
      ? `cidr:${scope.value}`
      : scope.kind === 'ip'
        ? `ip:${scope.value}`
        : `domain:${scope.value.toLowerCase()}`;

  return {
    key: normalizedKey,
    display: cleaned,
    scope_kind: scope.kind,
    scope_value: scope.value,
  };
}

export function extractCanonicalTargetsFromBuffer(
  fileName: string,
  buf: Buffer,
  scopeMode: ScopeKindMode = 'auto',
): CanonicalExtractResult {
  const lower = fileName.trim().toLowerCase();
  const isZipMagic =
    buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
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
      targets: [],
      scopes: [],
      rawCount: 0,
      note: '非 .xlsx/.csv 文本清单格式，将上传原文件交由 Agent 自行读取',
    };
  }

  try {
    const texts =
      isXlsx || isZipMagic ? extractTextTokensFromXlsx(buf) : textTableCells(lower, buf);
    const rawTargets = extractRawTargetCandidates(texts);
    const seenKeys = new Set<string>();
    const targets: CanonicalAssetTarget[] = [];
    const scopeMap = new Map<string, AttachmentScopeItem>();
    let rawCount = 0;

    for (const raw of rawTargets) {
      const canonical = canonicalizeAssetTarget(raw, scopeMode);
      if (!canonical) continue;
      rawCount++;
      if (!seenKeys.has(canonical.key)) {
        seenKeys.add(canonical.key);
        targets.push(canonical);
      }
      const sKey = `${canonical.scope_kind}:${canonical.scope_value}`;
      if (!scopeMap.has(sKey) && scopeMap.size < 300) {
        scopeMap.set(sKey, { kind: canonical.scope_kind, value: canonical.scope_value });
      }
    }

    return {
      parsed: true,
      targets,
      scopes: Array.from(scopeMap.values()),
      rawCount,
      note:
        targets.length > 0
          ? `已解析 ${targets.length} 条去重目标（${scopeMap.size} 条 Scope）`
          : '未在文件中识别出有效域名/IP/CIDR，将上传原文件交由 Agent 自行读取',
    };
  } catch {
    return {
      parsed: false,
      targets: [],
      scopes: [],
      rawCount: 0,
      note: '表格解析失败（可能已加密或格式特殊），将上传原文件交由 Agent 自行读取',
    };
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoreZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = entry.data;
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8); // Store
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12); // First valid DOS date, 1980-01-01
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0x0800, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0x21, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function cleanXmlText(input: string): string {
  return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '');
}

function escapeXmlValue(input: string): string {
  return cleanXmlText(input)
    .replace(/&/g, '&amp;')
    .replace(/\r/g, '&#13;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetter(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Build a zero-dependency valid OpenXML .xlsx spreadsheet readable by Excel, LibreOffice & extractTextTokensFromXlsx. */
export function buildSimpleXlsxBuffer(
  sheetName: string,
  headers: string[],
  rows: string[][],
): Buffer {
  const name = cleanXmlText(sheetName).replace(/[\\/?*[\]:]/g, '').trim().replace(/^'+/, '').slice(0, 31);
  const safeSheet = escapeXmlValue(cleanXmlText(name).trim().replace(/'+$/, '') || 'Assets');
  if (rows.length >= 1048576) throw new Error('数据超过 Excel 单表行数限制，请使用 CSV 导出');
  const allRows = [headers, ...rows];
  const rowXmlParts = allRows.map((row, rIdx) => {
    if (row.length > 16384) throw new Error('数据超过 Excel 单表列数限制');
    const rowNum = rIdx + 1;
    const cellsXml = row
      .map((val, cIdx) => {
        const ref = `${colIndexToLetter(cIdx)}${rowNum}`;
        const value = val ?? '';
        if (value.length > 32767) throw new Error(`单元格 ${ref} 超过 Excel 的 32767 字符限制，请使用 CSV`);
        const safeText = escapeXmlValue(value);
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${safeText}</t></is></c>`;
      })
      .join('');
    return `<row r="${rowNum}">${cellsXml}</row>`;
  });

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowXmlParts.join('')}</sheetData>` +
    '</worksheet>';

  return buildStoreZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ]);
}

function credentialMatchesTarget(credDomain: string, t: CanonicalAssetTarget): boolean {
  const cd = credDomain.trim().toLowerCase().replace(/:\d+$/, '');
  if (!cd) return false;
  const sv = t.scope_value.toLowerCase();
  const dispHost = normalizeCredentialDomain(t.display).toLowerCase().replace(/:\d+$/, '');
  return cd === sv || cd === dispHost || dispHost.endsWith(`.${cd}`) || cd.endsWith(`.${sv}`);
}

export function buildDeduplicatedAssetFile(
  originalName: string,
  targets: CanonicalAssetTarget[],
  credentials: TaskCredentialInput[] = [],
): { fileName: string; buffer: Buffer; mimeType: string } {
  const cleanName = originalName.trim() || 'assets.xlsx';
  const lower = cleanName.toLowerCase();
  const base = cleanName.replace(/\.[^.]+$/, '') || 'assets';
  const hasCreds = credentials.length > 0;
  const headers = hasCreds ? ['target', 'scope_kind', 'username', 'password', 'note'] : ['target', 'scope_kind'];

  let rows: string[][];
  if (!hasCreds) {
    rows = targets.map((t) => [t.display, t.scope_kind]);
  } else {
    rows = [];
    const matchedCredIdxs = new Set<number>();
    for (const t of targets) {
      const hits: number[] = [];
      credentials.forEach((c, idx) => {
        if (credentialMatchesTarget(c.domain, t)) hits.push(idx);
      });
      if (hits.length === 0) {
        rows.push([t.display, t.scope_kind, '', '', '']);
      } else {
        for (const idx of hits) {
          matchedCredIdxs.add(idx);
          const c = credentials[idx];
          rows.push([t.display, t.scope_kind, c.username, c.password, c.note || '']);
        }
      }
    }
    const baseLower = base.toLowerCase();
    credentials.forEach((c, idx) => {
      if (matchedCredIdxs.has(idx)) return;
      const cd = c.domain.trim().toLowerCase();
      // Preserve file-level or non-host-specific credentials without pulling back filtered duplicate hosts
      const isGeneric = !cd || cd === baseLower || !canonicalizeAssetTarget(cd);
      if (isGeneric) {
        rows.push(['', '', c.username, c.password, c.note || '']);
      }
    });
  }

  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
    return {
      fileName: `${base}_dedup.xlsx`,
      buffer: buildSimpleXlsxBuffer('Assets', headers, rows),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  const csvLines = [
    headers.join(','),
    ...rows.map((r) => r.map(csvEscape).join(',')),
  ];
  return {
    fileName: `${base}_dedup.csv`,
    buffer: Buffer.from(csvLines.join('\n') + '\n', 'utf8'),
    mimeType: 'text/csv; charset=utf-8',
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
      : textTableCells(lower, buf);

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
