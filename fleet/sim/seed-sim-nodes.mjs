#!/usr/bin/env node
const FLEET_URL = (process.env.FLEET_URL || 'http://127.0.0.1:9090').replace(/\/+$/, '');
const FLEET_TOKEN = process.env.FLEET_TOKEN || '';

const headers = { 'Content-Type': 'application/json' };
if (FLEET_TOKEN) headers.Authorization = `Bearer ${FLEET_TOKEN}`;

const SIM_TEXT = [
  '127.0.0.1:2221:root:artexsim123:sim-node-1:sim,root',
  '127.0.0.1:2222:root:artexsim123:sim-node-2:sim,root',
  '127.0.0.1:2223:ops:artexsim123:sim-node-3:sim,sudo',
].join('\n');

async function main() {
  const listRes = await fetch(`${FLEET_URL}/api/nodes`, { headers });
  if (!listRes.ok) {
    throw new Error(`无法连接 ArtexFleet (${FLEET_URL}): HTTP ${listRes.status}`);
  }
  const { nodes = [] } = await listRes.json();
  const existingKeys = new Set(nodes.map((n) => `${n.host}:${n.ssh_port}`));

  const lines = SIM_TEXT.split('\n').filter((line) => {
    const [host, port] = line.split(':');
    return !existingKeys.has(`${host}:${port}`);
  });

  if (lines.length === 0) {
    console.log('[sim:seed] 3 个模拟节点已全部存在，无需重复导入。');
    return;
  }

  const importRes = await fetch(`${FLEET_URL}/api/nodes/bulk-import`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: lines.join('\n'), dry_run: false }),
  });

  if (!importRes.ok) {
    throw new Error(`导入失败: ${await importRes.text()}`);
  }
  const data = await importRes.json();
  console.log(`[sim:seed] 已导入 ${data.created.length} 个模拟节点:`);
  for (const n of data.created) {
    console.log(`  - ${n.name} (${n.ssh_user}@${n.host}:${n.ssh_port})`);
  }
}

main().catch((err) => {
  console.error('[sim:seed] Error:', err.message);
  process.exit(1);
});
