import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { downloadUntilReady } from '../src/auto-download.js';

// The wait between tries does not keep Node running. In the service, the web server does; here, this timer does.
const keepRunning = setInterval(() => {}, 1000);
after(() => clearInterval(keepRunning));

test('tries again until the model is there, then stops', async () => {
  let attempts = 0;
  await downloadUntilReady(() => attempts === 3, async () => { attempts++; }, { retryMs: 1 });
  assert.equal(attempts, 3);
});

test('does nothing if the model is already there', async () => {
  await downloadUntilReady(() => true, () => assert.fail('should not download'));
});

test('stops waiting when the service stops', async () => {
  const stop = new AbortController();
  let attempts = 0;
  await downloadUntilReady(() => false, async () => { attempts++; setTimeout(() => stop.abort(), 5); }, { signal: stop.signal });
  assert.equal(attempts, 1);
});
