import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { queueRequestIsCurrent } from '../player/static/preferences.mjs';

test('retained queue actions are inert during animated dismissal and after revision changes', async () => {
  const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
  const consumer = source.slice(source.indexOf('function queueAction('), source.indexOf('\nfunction renderQueue('));
  const state = { actionView: 'queue', queueRevision: 3, preferences: { queue: ['one'] } };
  let closing = true;
  const dialog = { open: true, classList: { contains: () => closing } };
  let callback;
  let calls = 0;
  const context = vm.createContext({ state, queueRequestIsCurrent, $: () => dialog,
    actionButton: (_label, operation) => { callback = operation; return { dataset: {} }; },
    track: { id: 'one' }, operation: () => calls++,
  });
  vm.runInContext(consumer + '\nqueueAction("Play", 0, track, "play", operation);', context);
  callback(); assert.equal(calls, 0);
  closing = false; callback(); assert.equal(calls, 1);
  state.queueRevision++; callback(); assert.equal(calls, 1);
  state.queueRevision--; dialog.open = false; callback(); assert.equal(calls, 1);
});
