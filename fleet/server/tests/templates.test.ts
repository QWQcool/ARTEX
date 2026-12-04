import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  composeArgs,
  extractSetupToken,
  parseBulkNodesText,
  renderArtexEnv,
  renderBackupArchiveCommand,
  renderImageComposeYaml,
} from '../templates.js';

test('parseBulkNodesText parses colon, CSV, IPv6, and reports errors cleanly', () => {
  const input = [
    '# comment line',
    '10.0.0.1:22:root:Pass123!:hk-node-1:hk,prod',
    '10.0.0.2:2222:ops:OpsPass:jp-node-2:jp',
    'host,port,user,password,name,tags',
    '192.168.1.50,22,ubuntu,UbuntuPw,lab-1,lab;test',
    '[2001:db8::1]:22:root:V6Pass:v6-node:ipv6',
    'bad-node:99999:root:pass',
    '',
  ].join('\r\n');

  const res = parseBulkNodesText(input);
  assert.equal(res.errors.length, 1);
  assert.equal(res.items.length, 4);

  assert.equal(res.items[0].host, '10.0.0.1');
  assert.equal(res.items[0].ssh_port, 22);
  assert.equal(res.items[0].use_sudo, false);
  assert.deepEqual(res.items[0].tags, ['hk', 'prod']);

  assert.equal(res.items[1].ssh_port, 2222);
  assert.equal(res.items[1].ssh_user, 'ops');
  assert.equal(res.items[1].use_sudo, true);
  assert.equal(res.items[1].sudo_password, 'OpsPass');

  assert.equal(res.items[2].host, '192.168.1.50');
  assert.deepEqual(res.items[2].tags, ['lab', 'test']);

  assert.equal(res.items[3].host, '2001:db8::1');
  assert.equal(res.items[3].name, 'v6-node');
});

test('renderArtexEnv generates LF-only env and escapes $', () => {
  const env = renderArtexEnv({
    postgresPassword: 'pg$pass\r\n',
    runnerToken: 'runner-tok-123',
    bindAddr: '127.0.0.1',
    artexPort: 8787,
    imageTag: 'v0.7.1',
  });
  assert.equal(env.includes('\r'), false);
  assert.ok(env.includes('POSTGRES_PASSWORD=pg$$pass\n'));
  assert.ok(env.includes('ARTEX_RUNNER_TOKEN=runner-tok-123\n'));
  assert.ok(env.includes('ARTEX_SANDBOX=required\n'));

  const redacted = renderArtexEnv({
    postgresPassword: 'real-password',
    runnerToken: 'real-token',
    anthropicApiKey: 'sk-ant-secret',
    redactSecrets: true,
  });
  assert.equal(redacted.includes('real-password'), false);
  assert.equal(redacted.includes('sk-ant-secret'), false);
  assert.ok(redacted.includes('POSTGRES_PASSWORD=<REDACTED>'));
});

test('renderImageComposeYaml includes all 4 ARTEX images and build-only profile', () => {
  const yaml = renderImageComposeYaml({
    imagePrefix: 'ghcr.io/qwqcool/artex/',
    imageTag: 'v1.0.0',
  });
  assert.ok(yaml.includes('image: ghcr.io/qwqcool/artex:${ARTEX_IMAGE_TAG:-v1.0.0}'));
  assert.ok(yaml.includes('image: ghcr.io/qwqcool/artex-runner:${ARTEX_IMAGE_TAG:-v1.0.0}'));
  assert.ok(yaml.includes('image: ghcr.io/qwqcool/artex-worker:${ARTEX_IMAGE_TAG:-v1.0.0}'));
  assert.ok(yaml.includes('image: ghcr.io/qwqcool/artex-egress-proxy:${ARTEX_IMAGE_TAG:-v1.0.0}'));
  assert.ok(yaml.includes('profiles: ["build-only"]'));
  assert.ok(yaml.includes('POSTGRES_HOST_AUTH_METHOD: scram-sha-256'));
  assert.ok(yaml.includes('ARTEX_TASK_DNS: ${ARTEX_TASK_DNS:-}'));

  assert.equal(composeArgs(false), '-f docker-compose.yml');
  assert.equal(composeArgs(true), '-f docker-compose.yml -f docker-compose.selinux.yml');
});

test('extractSetupToken strips ANSI and picks latest token', () => {
  const logs = [
    '2026/12/03 10:00:00 [auth] no admin password is set. Setup token for the /setup page: aaaa1111bbbb2222cccc3333dddd4444',
    '\x1b[32m2026/12/03 10:05:00 [auth] no admin password is set. Setup token for the /setup page: 99998888777766665555444433332222\x1b[0m',
  ].join('\r\n');
  assert.equal(extractSetupToken(logs), '99998888777766665555444433332222');
  assert.equal(extractSetupToken('no token here'), null);
});

test('Dockerfile.sim-node uses apk --upgrade and avoids masking apk errors with ungrouped ||', () => {
  const dockerfilePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../sim/Dockerfile.sim-node',
  );
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
  assert.ok(dockerfile.includes('apk add --no-cache --upgrade'));
  assert.doesNotMatch(dockerfile, /&&\s*grep\s+-q[^\n]*\|\|\s*echo/);
});

test('renderBackupArchiveCommand uses if-guard and single -C for BusyBox tar compatibility', () => {
  const cmd = renderBackupArchiveCommand('/opt/artex', '/tmp/stage dir', '/tmp/out.tar.gz');
  const lines = cmd.split('\n');
  assert.equal(lines[0], 'set -e');
  assert.ok(cmd.includes('ITEMS="postgres.sql"'));
  assert.ok(cmd.includes("if [ -e \"$d\" ]; then cp -a \"$d\" '/tmp/stage dir'/; ITEMS=\"$ITEMS $d\"; fi"));
  assert.doesNotMatch(cmd, /\[ -e "\$d" \]\s*&&/);
  const tarLine = lines.find((l) => l.startsWith('tar -czf '));
  assert.ok(tarLine, 'Missing tar -czf line');
  assert.equal((tarLine.match(/(?:^|\s)-C(?:\s|$)/g) || []).length, 1);
  assert.ok(tarLine.includes("-C '/tmp/stage dir' $ITEMS"));
  assert.ok(cmd.includes("chmod 644 '/tmp/out.tar.gz'"));
});
