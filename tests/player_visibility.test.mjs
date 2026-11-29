import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { localSearchTracks } from '../player/static/discovery.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('async function setTrackVisibility('), source.indexOf('\nfunction searchStorage('));
const intent = source.slice(source.indexOf('function noteMusicSelection('), source.indexOf('\nfunction trackRow('));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function setup(request) {
  const track = { id: 'video000111', title: 'Owned', artist: 'Artist', hidden: true };
  const audio = { paused: false }, preferences = { context: ['video000111'], queue: ['video000111'] };
  const state = { userId: '111', csrf: 'fake', sessionGeneration: 1, visibilityJobs: new Map(), tracks: [track], audio, current: { id: 'other' }, preferences, actionView: null, musicIntent: 0 };
  const calls = []; let renders = 0;
  const context = vm.createContext({ state, request, renderLibrary() { renders++; }, renderPlaylists() {}, renderDiscover() {},
    setContext: ids => calls.push(['context', Array.from(ids)]), playTrack: track => calls.push(['play', track.id]), togglePlay: () => calls.push(['resume']),
  });
  vm.runInContext(intent + consumer, context);
  return { state, track, audio, preferences, calls, context, renders: () => renders };
}

test('visibility changes retain authoritative tracks, current audio, preferences and duplicate pending identity', async () => {
  const pending = deferred(); let posts = 0;
  const { context, state, track, audio, preferences } = setup(async (path, payload) => { posts++; assert.equal(path, '/api/library/visibility'); assert.equal(payload.track_id, track.id); return pending.promise; });
  const first = context.setTrackVisibility(track, false);
  await context.setTrackVisibility(track, true);
  assert.equal(posts, 1); pending.resolve({ track_id: track.id, hidden: false }); await first;
  assert.equal(state.tracks.length, 1); assert.equal(state.tracks[0].hidden, false); assert.equal(state.audio, audio); assert.equal(state.preferences, preferences);
  assert.deepEqual(preferences.queue, [track.id]); assert.deepEqual(preferences.context, [track.id]);
});

test('restore-and-play only plays for the latest explicit selection, same pending restore renews intent', async () => {
  for (const renew of [false, true]) {
    const pending = deferred(); let posts = 0;
    const { context, state, track, calls } = setup(async () => { posts++; return pending.promise; });
    const first = context.setTrackVisibility(track, false, { play: true }); context.noteMusicSelection();
    if (renew) await context.setTrackVisibility(track, false, { play: true });
    pending.resolve({ track_id: track.id, hidden: false }); await first;
    assert.equal(posts, 1); assert.equal(state.tracks[0].hidden, false); assert.equal(calls.some(call => call[0] === 'play'), renew);
  }
});

test('late visibility response cannot change a newer owner/session or clear its same-track pending entry', async () => {
  const pending = deferred(); const { context, state, track, renders } = setup(async () => pending.promise);
  const first = context.setTrackVisibility(track, false); const before = renders();
  const otherTracks = [{ id: track.id, title: 'B owns own copy', hidden: true }], replacement = { owner: '222', pending: true };
  state.userId = '222'; state.sessionGeneration++; state.csrf = 'B'; state.tracks = otherTracks; state.visibilityJobs.set(track.id, replacement);
  pending.resolve({ track_id: track.id, hidden: false }); await first;
  assert.equal(state.tracks, otherTracks); assert.equal(state.visibilityJobs.get(track.id), replacement); assert.equal(replacement.pending, true); assert.equal(renders(), before);
});

test('visibility failure stays visible and retry can succeed without pretending the track changed', async () => {
  let fail = true; const { context, state, track } = setup(async () => { if (fail) throw new Error('Temporary failure'); return { track_id: track.id, hidden: false }; });
  await context.setTrackVisibility(track, false); assert.equal(state.tracks[0].hidden, true); assert.match(state.visibilityJobs.get(track.id).error, /Temporary/);
  assert.equal(state.visibilityJobs.get(track.id).pending, false); fail = false;
  await context.setTrackVisibility(track, false); assert.equal(state.tracks[0].hidden, false); assert.equal(state.visibilityJobs.get(track.id).error, undefined);
});

test('ordinary local search excludes hidden songs but keeps original full library untouched', () => {
  const tracks = [{ id: 'visible', title: 'Song', artist: 'A' }, { id: 'hidden', title: 'Song', artist: 'B', hidden: true }];
  assert.deepEqual(localSearchTracks(tracks, 'song').map(track => track.id), ['visible']); assert.equal(tracks.length, 2);
});
