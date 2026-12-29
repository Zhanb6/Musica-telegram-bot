import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePreferences, nextTrackId, nextPlayback, consumeQueuedRequest, queueRequestIsCurrent, shuffledQueue } from '../player/static/preferences.mjs';

const tracks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'blocked', supported: false }];

test('restored queue excludes unavailable, foreign-user and malformed identities; context deduplicates', () => {
  const saved = { queue: ['a', 'foreign', 'a', 'blocked', null, {}, 'c'], context: ['a', 'a', 'b', 'foreign'], contextTrack: 'b', repeat: 'one', shuffle: true, sort: 'artist' };
  assert.deepEqual(validatePreferences(saved, tracks), { queue: ['a', 'a', 'c'], context: ['a', 'b'], contextTrack: 'b', repeat: 'one', shuffle: true, sort: 'artist' });
  // The same stored identities cannot enter another account with a different library.
  assert.deepEqual(validatePreferences(saved, [{ id: 'other-account-song' }]).queue, []);
});

test('corrupt and legacy preferences restore safe defaults', () => {
  for (const value of [null, undefined, 'bad', { queue: {}, repeat: 'invalid', shuffle: 'true', sort: '__proto__' }]) {
    assert.deepEqual(validatePreferences(value, tracks), { queue: [], context: [], contextTrack: null, repeat: 'off', shuffle: false, sort: 'recent' });
  }
});

test('repeat one applies to ended, but explicit next and previous still change song', () => {
  const queue = ['a', 'b', 'c'];
  assert.equal(nextTrackId(queue, 'b', { repeat: 'one', automatic: true }), 'b');
  assert.equal(nextTrackId(queue, 'b', { repeat: 'one' }), 'c');
  assert.equal(nextTrackId(queue, 'b', { repeat: 'one', direction: -1 }), 'a');
});

test('automatic queue stops at end without repeat and loops only in repeat all', () => {
  assert.equal(nextTrackId(['a', 'b'], 'b', { automatic: true }), null);
  assert.equal(nextTrackId(['a', 'b'], 'b', { automatic: true, repeat: 'all' }), 'a');
  assert.equal(nextTrackId([], 'a', { automatic: true, repeat: 'all' }), null);
  assert.equal(nextTrackId(['a'], 'a', { automatic: true }), null);
});

test('shuffle keeps current song, contains every queued identity once, and does not mutate source', () => {
  const queue = ['a', 'b', 'c', 'd'];
  const shuffled = shuffledQueue(queue, 'b', () => 0);
  assert.equal(shuffled[0], 'b');
  assert.deepEqual([...shuffled].sort(), queue);
  assert.deepEqual(queue, ['a', 'b', 'c', 'd']);
  // A shuffled queue still has a finite end when repeat is off.
  assert.equal(nextTrackId(shuffled, shuffled.at(-1), { automatic: true }), null);
});


test('a request already in the automatic context plays immediately after current', () => {
  const preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['c'] }, tracks);
  const result = nextPlayback(preferences, 'a', { automatic: true });
  assert.equal(result.id, 'c');
  assert.equal(result.fromQueue, true);
  assert.deepEqual(result.preferences.queue, []);
  assert.equal(result.preferences.contextTrack, 'a');
  // After the explicit request, continue where the automatic context stopped.
  assert.equal(nextPlayback(result.preferences, 'c', { automatic: true }).id, 'b');
});

test('explicit requests retain insertion order, including repeats, ahead of repeat-one', () => {
  let preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['c', 'b', 'c'], repeat: 'one' }, tracks);
  let current = 'a';
  for (const expected of ['c', 'b', 'c']) {
    const result = nextPlayback(preferences, current, { automatic: true });
    assert.equal(result.id, expected);
    preferences = result.preferences; current = result.id;
  }
  assert.equal(nextPlayback(preferences, current, { automatic: true }).id, 'c');
});

test('reordering and removing pending requests never changes current context or cursor', () => {
  const initial = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['a', 'c', 'b'] }, tracks);
  const edited = validatePreferences({ ...initial, queue: ['b', 'c'] }, tracks);
  assert.deepEqual(edited.context, initial.context);
  assert.equal(edited.contextTrack, 'a');
  assert.equal(nextPlayback(edited, 'a').id, 'b');
  assert.deepEqual(initial.queue, ['a', 'c', 'b']);
});

test('reload sanitizes both pending requests and automatic context against current owner library', () => {
  const restored = validatePreferences({ queue: ['a', 'foreign', 'b'], context: ['foreign', 'b', 'b'], contextTrack: 'foreign' }, tracks);
  assert.deepEqual(restored.queue, ['a', 'b']);
  assert.deepEqual(restored.context, ['b']);
  assert.equal(restored.contextTrack, null);
  assert.deepEqual(validatePreferences(restored, [{ id: 'new-user-song' }]).queue, []);
  assert.deepEqual(validatePreferences(restored, [{ id: 'new-user-song' }]).context, []);
});


test('prioritizing the immediate next context song does not play it twice after the explicit queue', () => {
  const preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['b'] }, tracks);
  const request = nextPlayback(preferences, 'a', { automatic: true });
  assert.equal(request.id, 'b');
  assert.equal(nextPlayback(request.preferences, 'b', { automatic: true }).id, 'c');
});


test('queue row selection and automatic next share cursor advancement before resuming context', () => {
  const preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['b'] }, tracks);
  const clicked = consumeQueuedRequest(preferences, 'a', 0);
  assert.deepEqual(clicked, nextPlayback(preferences, 'a'));
  assert.equal(nextPlayback(clicked.preferences, 'b', { automatic: true }).id, 'c');
});

test('clicking one duplicate queued request removes only its index and preserves remaining order', () => {
  const preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['c', 'b', 'b', 'a'] }, tracks);
  const clicked = consumeQueuedRequest(preferences, 'a', 2);
  assert.equal(clicked.id, 'b');
  assert.deepEqual(clicked.preferences.queue, ['c', 'b', 'a']);
  assert.equal(clicked.preferences.contextTrack, 'b');
  assert.deepEqual(preferences.queue, ['c', 'b', 'b', 'a']);
  assert.equal(consumeQueuedRequest(preferences, 'a', 99).id, null);
});


test('stale queue actions cannot address shifted indices, including duplicate song requests', () => {
  const preferences = validatePreferences({ queue: ['b', 'b', 'c'] }, tracks);
  const request = { revision: 10, index: 1, id: 'b' };
  assert.equal(queueRequestIsCurrent(preferences, request, 10), true);
  const consumed = consumeQueuedRequest(preferences, 'a', 0).preferences;
  assert.equal(queueRequestIsCurrent(consumed, request, 11), false);
  // Even the same song at the same shifted index is a different queue instance.
  assert.equal(queueRequestIsCurrent(preferences, request, 11), false);
  assert.equal(queueRequestIsCurrent(consumed, { revision: 11, index: 0, id: 'b' }, 11), true);
});

test('upcoming list is a nonmutating projection of explicit requests then automatic playback', async () => {
  const { upcomingPlayback } = await import('../player/static/preferences.mjs');
  const initial = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['c', 'b', 'b'] }, tracks);
  const snapshot = structuredClone(initial);
  assert.deepEqual(upcomingPlayback(initial, 'a'), [
    { id: 'c', index: 0, repeat: false }, { id: 'b', index: 1, repeat: false }, { id: 'b', index: 2, repeat: false },
    { id: 'c', index: null, repeat: false },
  ]);
  assert.deepEqual(initial, snapshot);
});

test('upcoming list shows actual remaining context instead of a false empty manual queue', async () => {
  const { upcomingPlayback } = await import('../player/static/preferences.mjs');
  const preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a' }, tracks);
  assert.deepEqual(upcomingPlayback(preferences, 'a').map(item => item.id), ['b', 'c']);
  assert.deepEqual(upcomingPlayback({ ...preferences, contextTrack: 'c' }, 'c'), []);
  assert.deepEqual(upcomingPlayback({ ...preferences, contextTrack: null }, null).map(item => item.id), ['a', 'b', 'c']);
  assert.deepEqual(upcomingPlayback(validatePreferences({}, tracks), null), []);
});

test('upcoming repeat one waits for requests, repeat all wraps once and shuffled order stays intact', async () => {
  const { upcomingPlayback } = await import('../player/static/preferences.mjs');
  const one = validatePreferences({ context: ['a', 'b', 'c'], contextTrack: 'a', queue: ['c', 'b'], repeat: 'one' }, tracks);
  assert.deepEqual(upcomingPlayback(one, 'a'), [
    { id: 'c', index: 0, repeat: false }, { id: 'b', index: 1, repeat: false }, { id: 'b', index: null, repeat: true },
  ]);
  assert.deepEqual(upcomingPlayback({ ...one, queue: [] }, 'a'), [{ id: 'a', index: null, repeat: true }]);
  assert.deepEqual(upcomingPlayback({ ...one, queue: [] }, null), []);
  const all = validatePreferences({ context: ['a', 'c', 'b'], contextTrack: 'c', shuffle: true, repeat: 'all' }, tracks);
  assert.deepEqual(upcomingPlayback(all, 'c').map(item => item.id), ['b', 'a', 'c']);
});

test('upcoming transition sequence agrees with actual nextPlayback across cursor and repetition combinations', async () => {
  const { upcomingPlayback } = await import('../player/static/preferences.mjs');
  for (const repeat of ['off', 'one', 'all']) for (const contextTrack of [null, 'a', 'c']) for (const queue of [[], ['a'], ['c', 'b', 'c']]) {
    let preferences = validatePreferences({ context: ['a', 'b', 'c'], contextTrack, queue, repeat }, tracks);
    let current = 'a';
    const projected = upcomingPlayback(preferences, current);
    for (const item of projected) {
      const next = nextPlayback(preferences, current, { automatic: true });
      assert.equal(item.id, next.id);
      preferences = { ...next.preferences, contextTrack: next.fromQueue ? next.preferences.contextTrack : next.id };
      current = next.id;
    }
  }
});

test('large contexts keep stable order and the selected anchor beyond the limit; legacy explicit queue is never truncated', () => {
  const library = Array.from({ length: 3000 }, (_, i) => ({ id: `track-${i}` })); const ids = library.map(t => t.id);
  for (const anchor of [0, 2001, 2999]) {
    const value = validatePreferences({ context: ids, contextTrack: ids[anchor], queue: Array(2001).fill(ids[0]) }, library);
    assert.equal(value.context.length, 2000); assert.ok(value.context.includes(ids[anchor])); assert.equal(value.contextTrack, ids[anchor]);
    const first = ids.indexOf(value.context[0]); assert.deepEqual(value.context, ids.slice(first, first + 2000)); assert.equal(value.queue.length, 2001);
  }
});

test('moving an upcoming song changes only the automatic order that will really play', async () => {
  const { upcomingPlayback, moveUpcoming } = await import('../player/static/preferences.mjs');
  for (const repeat of ['off', 'all']) for (const contextTrack of ['b', null]) {
    const base = { queue: [], context: ['a', 'b', 'c', 'd', 'e'], contextTrack, repeat };
    const before = upcomingPlayback(base, contextTrack).map(item => item.id), movable = before.filter(id => id !== contextTrack).length;
    for (let from = 0; from < movable; from++) for (let to = 0; to < movable; to++) {
      const expected = [...before]; expected.splice(to, 0, expected.splice(from, 1)[0]);
      const context = moveUpcoming(base, contextTrack, from, to);
      assert.deepEqual([...context].sort(), ['a', 'b', 'c', 'd', 'e']);
      assert.deepEqual(upcomingPlayback({ ...base, context }, contextTrack).map(item => item.id), expected, `${repeat} ${contextTrack} ${from}>${to}`);
    }
  }
  const requested = { queue: ['e'], context: ['a', 'b', 'c', 'd'], contextTrack: 'a', repeat: 'off' };
  assert.deepEqual(upcomingPlayback({ ...requested, context: moveUpcoming(requested, 'a', 2, 0) }, 'a').map(item => item.id), ['e', 'd', 'b', 'c']);
});
