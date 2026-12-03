import assert from 'node:assert/strict';
import test from 'node:test';
import { runWithConcurrency } from '../deployer.js';

test('runWithConcurrency caps concurrent workers and isolates per-item failures', async () => {
  const items = [0, 1, 2, 3, 4, 5, 6];
  let active = 0;
  let peak = 0;
  const completed: number[] = [];
  const failed: number[] = [];

  await runWithConcurrency(
    items,
    3,
    async (item) => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 15));
      try {
        if (item === 2 || item === 5) {
          throw new Error(`boom-${item}`);
        }
        completed.push(item);
      } finally {
        active--;
      }
    },
    (item) => {
      failed.push(item);
    },
  );

  assert.ok(peak <= 3 && peak >= 2);
  assert.deepEqual(completed.sort((a, b) => a - b), [0, 1, 3, 4, 6]);
  assert.deepEqual(failed.sort((a, b) => a - b), [2, 5]);
});
