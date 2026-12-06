import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = path.join(rootDir, 'dist', 'server', 'index.js');
const webIndex = path.join(rootDir, 'web', 'dist', 'index.html');

if (!fs.existsSync(serverEntry) || fs.statSync(serverEntry).size < 100) {
  console.error('[verify-dist] Missing or empty server entry:', serverEntry);
  process.exit(1);
}
if (!fs.existsSync(webIndex)) {
  console.error('[verify-dist] Missing web index.html:', webIndex);
  process.exit(1);
}

const html = fs.readFileSync(webIndex, 'utf8');
const assetRefs = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)].map((m) => m[1]);
if (assetRefs.length < 2) {
  console.error('[verify-dist] Expected compiled JS and CSS assets in index.html, found:', assetRefs);
  process.exit(1);
}

for (const assetName of assetRefs) {
  const fullPath = path.join(rootDir, 'web', 'dist', 'assets', assetName);
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).size < 100) {
    console.error('[verify-dist] Missing or empty compiled web asset:', fullPath);
    process.exit(1);
  }
}

console.log(`[verify-dist] OK: server entry + ${assetRefs.length} compiled web bundles verified.`);
