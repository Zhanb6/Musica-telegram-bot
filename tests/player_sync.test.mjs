import test from 'node:test';
import assert from 'node:assert/strict';
import { PreferenceSync } from '../player/static/sync.mjs';
const prefs = (queue = []) => ({ queue, context: ['a', 'b'], contextTrack: 'a', shuffle: false, repeat: 'off', sort: 'recent' });
const remote = (revision = 0, queue = []) => ({ revision, preferences: prefs(queue), resume: null });
function fixture({ read = async () => remote(), write = async body => remote(body.revision + 1, body.preferences.queue), now = () => 20000 } = {}) {
  const callbacks = [], conflicts = [], statuses = [], metadata = [], timers = new Map(); let timer = 0;
  const sync = new PreferenceSync({ read, write, now, onState: (value, options) => callbacks.push([value, options]), onConflict: value => conflicts.push(value), onStatus: value => statuses.push(value), onChange: value => metadata.push(value), schedule: callback => { timers.set(++timer, callback); return timer; }, cancel: id => timers.delete(id) });
  return { sync, callbacks, conflicts, statuses, metadata, timers };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('legacy local preferences migrate only into revision zero and unchanged edits do not write', async () => {
  const writes = []; const { sync } = fixture({ write: async body => { writes.push(body); return remote(1, body.preferences.queue); } });
  await sync.connect(prefs(['local']), true); assert.equal(sync.dirty, true); await sync.flush();
  assert.deepEqual(writes[0], { revision: 0, preferences: prefs(['local']) });
  sync.edit(prefs(['local'])); await sync.flush(); assert.equal(writes.length, 1);
  const other = fixture({ read: async () => remote(8, ['server']) }); await other.sync.connect(prefs(['old']), true);
  assert.deepEqual(other.sync.pending.queue, ['server']); assert.equal(other.sync.dirty, false);
});

test('CAS conflict retains local edits until explicit Remote or KeepLocal decision', async () => {
  let conflict = true; const writes = [];
  const { sync, conflicts } = fixture({ read: async () => remote(3), write: async body => { writes.push(body); if (conflict) throw Object.assign(new Error('Changed elsewhere'), { code: 'state_conflict', state: remote(4, ['remote']) }); return remote(5, body.preferences.queue); } });
  await sync.connect(prefs()); sync.edit(prefs(['local'])); await sync.flush();
  assert.deepEqual(sync.pending.queue, ['local']); assert.equal(sync.conflict.revision, 4); assert.ok(conflicts.at(-1));
  conflict = false; await sync.keepLocal(); assert.equal(writes.at(-1).revision, 4); assert.deepEqual(sync.pending.queue, ['local']); assert.equal(sync.conflict, null);
  sync.edit(prefs(['new-local'])); sync.setConflict(remote(6, ['latest-remote'])); sync.useRemote(); assert.deepEqual(sync.pending.queue, ['latest-remote']); assert.equal(sync.dirty, false);
});

test('offline dirty metadata survives reload and cannot silently overwrite another device', async () => {
  const initial = fixture({ read: async () => remote(2), write: async () => { throw new Error('Offline'); } });
  await initial.sync.connect(prefs()); initial.sync.edit(prefs(['offline'])); await initial.sync.flush();
  const metadata = initial.metadata.at(-1); assert.deepEqual(metadata, { dirty: true, revision: 2 });
  const restored = fixture({ read: async () => remote(3, ['other-device']) });
  await restored.sync.connect(initial.sync.pending, true, metadata);
  assert.deepEqual(restored.sync.pending.queue, ['offline']); assert.equal(restored.sync.conflict.revision, 3);
  const unchanged = fixture({ read: async () => remote(2) }); await unchanged.sync.connect(initial.sync.pending, true, metadata);
  assert.equal(unchanged.sync.conflict, null); await unchanged.sync.flush(); assert.deepEqual(unchanged.sync.pending.queue, ['offline']);
});

test('inflight write acknowledgement preserves newer edits for the next CAS revision', async () => {
  const pending = deferred(); let writes = 0;
  const { sync } = fixture({ write: async body => { writes++; return writes === 1 ? pending.promise : remote(body.revision + 1, body.preferences.queue); } });
  await sync.connect(prefs()); sync.edit(prefs(['first'])); const saving = sync.flush(); sync.edit(prefs(['second']));
  pending.resolve(remote(1, ['first'])); await saving;
  assert.equal(sync.revision, 1); assert.deepEqual(sync.pending.queue, ['second']); assert.equal(sync.dirty, true);
  await sync.flush(); assert.equal(sync.revision, 2); assert.deepEqual(sync.pending.queue, ['second']);
});

test('refresh is event-throttled, remote state applies without a playback callback and disposed responses are ignored', async () => {
  let now = 100, reads = 0; const pending = deferred();
  const { sync, callbacks } = fixture({ now: () => now, read: async () => { reads++; return reads === 1 ? remote(1) : pending.promise; } });
  await sync.connect(prefs()); await sync.refresh(); assert.equal(reads, 1);
  now += 15000; const loading = sync.refresh(); sync.dispose(); pending.resolve(remote(2, ['remote'])); await loading;
  assert.equal(callbacks.length, 1); assert.deepEqual(sync.pending.queue, []);
});

test('stable key ordering and identical remote data do not create spurious dirty conflicts', async () => {
  const reordered = Object.fromEntries(Object.entries(prefs()).reverse());
  const { sync } = fixture({ read: async () => ({ revision: 1, preferences: reordered, resume: null }) });
  await sync.connect(prefs()); sync.edit(prefs()); assert.equal(sync.dirty, false);
  sync.edit(prefs(['same'])); sync.setConflict(remote(2, ['same'])); await sync.keepLocal(); assert.equal(sync.dirty, false);
});

test('a delayed GET cannot roll back a newer acknowledged POST, including newer local edits', async () => {
  const reading = deferred(); let reads = 0;
  const { sync, callbacks } = fixture({ read: async () => ++reads === 1 ? remote(1, ['a']) : reading.promise });
  await sync.connect(prefs()); const refresh = sync.refresh({ force: true }); sync.edit(prefs(['b'])); await sync.flush();
  assert.equal(sync.revision, 2); sync.edit(prefs(['c'])); const applied = callbacks.length;
  reading.resolve(remote(1, ['a'])); await refresh;
  assert.equal(sync.revision, 2); assert.deepEqual(sync.pending.queue, ['c']); assert.equal(sync.dirty, true); assert.equal(callbacks.length, applied);
  await sync.flush(); assert.equal(sync.revision, 3); assert.deepEqual(sync.pending.queue, ['c']);
});

test('permanent validation errors are distinct from offline and oversized legacy queue is retained without POST', async () => {
  let writes = 0;
  const { sync, statuses } = fixture({ write: async () => { writes++; throw Object.assign(new Error('Invalid preferences'), { status: 400, code: 'invalid_preferences' }); } });
  await sync.connect(prefs()); sync.edit(prefs(['b'])); await sync.flush(); assert.equal(statuses.at(-1), 'invalid'); assert.deepEqual(sync.pending.queue, ['b']);
  sync.edit(prefs(Array(2001).fill('b'))); await sync.flush(); assert.equal(writes, 1); assert.equal(sync.pending.queue.length, 2001); assert.equal(statuses.at(-1), 'invalid');
  sync.edit(prefs(Array(2000).fill('b'))); await sync.flush(); assert.equal(writes, 2);
});

for (const choice of ['keep-conflict', 'remote', 'local']) test(`new GET3 survives old ACK2 with explicit ${choice} decision`, async () => {
  const get = deferred(), ack = deferred(); let reads = 0; const writes = [];
  const { sync } = fixture({ read: async () => ++reads === 1 ? remote(1, ['a']) : get.promise, write: async body => { writes.push(body); return writes.length === 1 ? ack.promise : remote(4, body.preferences.queue); } });
  await sync.connect(prefs()); const refreshing = sync.refresh({ force: true }); sync.edit(prefs(['b'])); const saving = sync.flush();
  get.resolve(remote(3, ['c'])); await refreshing; assert.equal(sync.conflict.revision, 3);
  let deciding; if (choice === 'remote') sync.useRemote(); if (choice === 'local') deciding = sync.keepLocal();
  ack.resolve(remote(2, ['b'])); await saving; if (deciding) await deciding;
  if (choice === 'keep-conflict') { assert.equal(sync.conflict.revision, 3); assert.deepEqual(sync.pending.queue, ['b']); assert.equal(sync.dirty, true); assert.equal(writes.length, 1); }
  if (choice === 'remote') { assert.equal(sync.revision, 3); assert.equal(sync.conflict, null); assert.deepEqual(sync.pending.queue, ['c']); assert.equal(sync.dirty, false); assert.equal(writes.length, 1); }
  if (choice === 'local') { assert.equal(writes.length, 2); assert.equal(writes[1].revision, 3); assert.deepEqual(writes[1].preferences.queue, ['b']); assert.equal(sync.revision, 4); assert.equal(sync.dirty, false); }
});

for (const order of ['new409-oldGET', 'newGET-old409']) test(`revision monotonicity includes conflict envelopes: ${order}`, async () => {
  const get = deferred(); let reject, reads = 0;
  const { sync } = fixture({ read: async () => ++reads === 1 ? remote(1, ['a']) : get.promise, write: async () => new Promise((_resolve, fail) => { reject = fail; }) });
  await sync.connect(prefs()); const refreshing = sync.refresh({ force: true }); sync.edit(prefs(['b'])); const saving = sync.flush();
  if (order === 'new409-oldGET') { reject(Object.assign(new Error(), { code: 'state_conflict', state: remote(3, ['c']) })); await saving; get.resolve(remote(2, ['old'])); await refreshing; }
  else { get.resolve(remote(3, ['c'])); await refreshing; reject(Object.assign(new Error(), { code: 'state_conflict', state: remote(2, ['old']) })); await saving; }
  assert.equal(sync.conflict.revision, 3); assert.deepEqual(sync.conflict.preferences.queue, ['c']); assert.deepEqual(sync.pending.queue, ['b']);
  sync.useRemote(); assert.equal(sync.revision, 3); assert.deepEqual(sync.pending.queue, ['c']);
});

test('a lost connection is retried by itself, an expired session is not', async () => {
  const timers = [], statuses = []; let failure = Object.assign(new Error('offline'), { status: 502 });
  const preferences = { queue: [], context: [] };
  const sync = new PreferenceSync({
    read: async () => { if (failure) throw failure; return { revision: 1, preferences }; }, write: async () => ({}),
    onStatus: status => statuses.push(status), schedule: (callback, delay) => { timers.push({ callback, delay }); return timers.length; }, cancel() {},
  });
  await sync.connect(preferences); assert.deepEqual(statuses, ['offline']); assert.equal(timers[0].delay, 30000);
  failure = null; timers[0].callback(); await sync.loading; assert.equal(statuses.at(-1), 'saved'); assert.equal(timers.length, 1);
  failure = Object.assign(new Error('expired'), { status: 401 }); await sync.refresh({ force: true }); assert.equal(timers.length, 1);
});
