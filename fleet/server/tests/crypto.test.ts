import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  decryptSecret,
  encryptSecret,
  generateArtexPassword,
  generateRandomSecret,
  loadOrCreateMasterKey,
  maskSecret,
} from '../crypto.js';

test('AES-256-GCM encrypt/decrypt round-trip and tamper rejection', () => {
  const key = crypto.randomBytes(32);
  const wrongKey = crypto.randomBytes(32);

  assert.equal(encryptSecret('', key), '');
  assert.equal(decryptSecret('', key), '');

  const plaintext = 'P@ssw0rd-中文-秘密!#123';
  const cipher = encryptSecret(plaintext, key);
  assert.ok(cipher.startsWith('v1:'));
  assert.notEqual(cipher, plaintext);
  assert.equal(decryptSecret(cipher, key), plaintext);

  assert.throws(() => decryptSecret(cipher, wrongKey));

  const parts = cipher.split(':');
  const buf = Buffer.from(parts[3], 'base64');
  buf[0] ^= 0xff;
  parts[3] = buf.toString('base64');
  assert.throws(() => decryptSecret(parts.join(':'), key));
});

test('loadOrCreateMasterKey persists file and supports env passphrase', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-key-'));
  try {
    const k1 = loadOrCreateMasterKey(dir);
    const k2 = loadOrCreateMasterKey(dir);
    assert.equal(k1.length, 32);
    assert.deepEqual(k1, k2);

    const env1 = loadOrCreateMasterKey(dir, 'my-cluster-passphrase');
    const env2 = loadOrCreateMasterKey(dir, 'my-cluster-passphrase');
    assert.equal(env1.length, 32);
    assert.deepEqual(env1, env2);
    assert.notDeepEqual(env1, k1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('password and secret generators meet ARTEX requirements', () => {
  for (let i = 0; i < 20; i++) {
    const pw = generateArtexPassword();
    assert.ok(pw.length >= 12 && Buffer.byteLength(pw, 'utf8') <= 72);
    assert.match(pw, /^[A-Za-z0-9]+$/);
  }
  assert.equal(generateRandomSecret(16, 'hex').length, 32);
  assert.equal(maskSecret('sk-ant-1234567890abcd'), 'sk-a...abcd');
  assert.equal(maskSecret('short'), '****');
});
