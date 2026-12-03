import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSaveLLMProfilePayload } from '../artex-client.js';
import type { LLMTemplatePublic } from '../types.js';

const sampleTemplate: LLMTemplatePublic & { api_key: string } = {
  id: 'tpl-1',
  name: 'e2e-test-llm',
  format: 'openai',
  base_url: 'https://api.openai.com/v1',
  proxy: '',
  model: 'gpt-4o-mini',
  api_key_hint: 'sk-...key',
  has_api_key: true,
  is_default: true,
  priority: 10,
  streaming: true,
  context_window_k: 128,
  max_tokens: 4096,
  created_at: '',
  updated_at: '',
  api_key: 'sk-test',
};

test('buildSaveLLMProfilePayload converts string profile id to integer for Go backend', () => {
  const fromString = buildSaveLLMProfilePayload(sampleTemplate, '42');
  assert.equal(fromString.id, 42);
  assert.equal(typeof fromString.id, 'number');

  const fromNumber = buildSaveLLMProfilePayload(sampleTemplate, 7);
  assert.equal(fromNumber.id, 7);

  for (const invalid of [undefined, '', '0', 0, -1, 'abc']) {
    const omitted = buildSaveLLMProfilePayload(sampleTemplate, invalid);
    assert.equal('id' in omitted, false);
  }
});
