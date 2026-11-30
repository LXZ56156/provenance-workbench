import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveConcurrency } from '../scripts/lib/adaptive-concurrency.mjs';

test('adaptive gate ramps up after successes and never exceeds max', async () => {
  const gate = new AdaptiveConcurrency({ min: 2, max: 5, step: 2, successesToRaise: 2 });
  assert.equal(await gate.acquire(), 1);
  assert.equal(await gate.acquire(), 2);
  let third = false;
  const waiting = gate.acquire().then(() => { third = true; });
  await Promise.resolve();
  assert.equal(third, false);
  gate.release({ success: true });
  await Promise.resolve();
  assert.equal(third, false, 'one success is below the raise threshold');
  gate.release({ success: true });
  await waiting;
  assert.equal(third, true);
  assert.equal(gate.limit, 4);
  gate.release({ success: true });
  gate.release({ success: true });
  assert.equal(gate.limit, 5);
  gate.release({ success: true });
  assert.equal(gate.limit, 5);
  assert.equal(gate.active, 0);
});

test('adaptive gate backs off to the minimum on repeated failures or a block', async () => {
  const gate = new AdaptiveConcurrency({ min: 2, max: 10, step: 3, successesToRaise: 1, failuresToLower: 2 });
  await gate.acquire();
  await gate.acquire();
  const third = gate.acquire();
  const fourth = gate.acquire();
  gate.release({ success: true });
  assert.equal(gate.limit, 5);
  gate.release({ failure: true });
  gate.release({ failure: true });
  assert.equal(gate.limit, 2);
  gate.release({ failure: true });
  gate.release({ blocked: true });
  await Promise.all([third, fourth]);
  assert.equal(gate.limit, 2);
  assert.equal(gate.active, 0);
  assert.ok(gate.events.some(event => event.reason === 'provider_block'));
});

test('adaptive gate closes waiting workers without leaking permits', async () => {
  const gate = new AdaptiveConcurrency({ min: 1, max: 1 });
  await gate.acquire();
  const waiting = gate.acquire();
  gate.close();
  await assert.rejects(waiting, /closed/);
  assert.equal(gate.active, 1);
});
