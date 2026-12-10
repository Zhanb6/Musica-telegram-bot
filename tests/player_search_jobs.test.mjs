import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { discoveryIdentity } from '../player/static/discovery.mjs';
import { validatePreferences, nextPlayback } from '../player/static/preferences.mjs';

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('async function addMusic('), source.indexOf("\n$('retry-auth')"));
const intent = source.slice(source.indexOf('function noteMusicSelection('), source.indexOf('\nfunction trackRow('));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function setup({ request, tracks = [], current = null, audio = null } = {}) {
  const state = { userId: '111', csrf: 'fake', sessionGeneration: 1, musicIntent: 0, addJobs: new Map(), tracks, current, audio, preferences: { queue: [], context: tracks.map(t => t.id), contextTrack: current?.id, repeat: 'off' } };
  const calls = [];
  const imported = { id: 'video000111', title: 'Resolved title', artist: 'Artist' };
  const context = vm.createContext({
    state, discoveryIdentity, request: (...args) => request(...args),
    renderDiscover() {}, refreshLibrary: async () => { if (!state.tracks.some(t => t.id === imported.id)) state.tracks.push(imported); return true; },
    setContext: ids => { calls.push(['context', Array.from(ids)]); state.preferences.context = Array.from(ids); },
    playTrack: (track, fromQueue, blocked) => { calls.push(['play', track.id, fromQueue, blocked]); state.current = track; },
    togglePlay: () => calls.push(['resume']), setTimeout: callback => queueMicrotask(callback), Date,
    validatePreferences, nextPlayback, savePreferences() {}, refreshQueueView() {}, renderPlaybackState() {},
  });
  vm.runInContext(intent + consumer, context);
  return { state, calls, context };
}
const result = { id: 'video000901', url: 'https://youtu.be/video000901?t=3', title: 'Search title', artist: 'Artist' };
const other = { ...result, id: 'video000902', url: 'https://youtu.be/video000902' };

test('import uses actual canonical job track ID and duplicate clicks/URL variants share one POST', async () => {
  const pending = deferred(); let posts = 0;
  const { context, state, calls } = setup({ request: async () => { posts++; return pending.promise; } });
  const first = context.addMusic(result);
  await context.addMusic({ ...result, url: 'https://www.youtube.com/watch?v=video000901' });
  assert.equal(posts, 1);
  pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await first;
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['context', ['video000111']], ['play', 'video000111']]);
  assert.equal(state.addJobs.get(result.id).trackId, 'video000111');
});

test('later explicit selection cancels old import autoplay while browsing leaves it enabled', async () => {
  for (const cancel of [false, true]) {
    const pending = deferred(); const { context, calls } = setup({ request: async () => pending.promise });
    const job = context.addMusic(result);
    if (cancel) context.noteMusicSelection();
    pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await job;
    assert.equal(calls.some(call => call[0] === 'play'), !cancel);
  }
});

test('natural next preserves pending import intent, explicit next cancels it', async () => {
  const step = source.slice(source.indexOf('function stepTrack('), source.indexOf('\nfunction ranking('));
  for (const automatic of [false, true]) {
    const pending = deferred();
    const a = { id: 'a', artist: 'Artist' }, b = { id: 'b', artist: 'Artist' };
    const { context, calls } = setup({ request: async () => pending.promise, tracks: [a, b], current: a });
    vm.runInContext(step, context);
    const job = context.addMusic(result); context.stepTrack(1, automatic);
    pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await job;
    assert.deepEqual(calls.filter(call => call[0] === 'play').map(call => call[1]), automatic ? ['b', 'video000111'] : ['b']);
  }
});

test('import exposes actual stages, permits retry after failure and marks blocked playback ready', async () => {
  let fail = true;
  const snapshots = [];
  const { context, state, calls } = setup({ request: async path => {
    if (fail) throw new Error('Temporary network error');
    if (path === '/api/library/add') return { job: { id: 'job', status: 'running', stage: 'downloading' } };
    return { job: { status: 'done', track_id: 'video000111' } };
  } });
  context.renderDiscover = () => snapshots.push(state.addJobs.get(result.id)?.message);
  await context.addMusic(result); assert.match(state.addJobs.get(result.id).error, /Temporary/);
  fail = false; await context.addMusic(result);
  assert.ok(snapshots.includes('Скачиваем песню…'));
  const play = calls.find(call => call[0] === 'play'); play[3]();
  assert.equal(state.addJobs.get(result.id).blocked, true);
});

test('concurrent videos are imported together and old owner completion never plays', async () => {
  const pending = deferred(); let posts = 0;
  const { context, state, calls } = setup({ request: async () => { posts++; return pending.promise; } });
  const job = context.addMusic(result);
  const second = context.addMusic(other, { play: false });
  assert.equal(posts, 2); assert.equal([...state.addJobs.values()].filter(item => item.active).length, 2);
  state.userId = '222'; pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await Promise.all([job, second]);
  assert.equal(calls.length, 0);
});

test('actual playTrack handles denied async play as ready instead of reporting playing', async () => {
  const playConsumer = source.slice(source.indexOf('function playTrack('), source.indexOf('\nfunction togglePlay('));
  const statuses = [];
  const state = { csrf: 'fake', generation: 0, trackErrors: new Map(), preferences: {}, previewFollowsCurrent: false, addJobs: new Map() };
  const audio = { paused: true, setAttribute() {}, addEventListener() {}, play: () => Promise.reject(Object.assign(new Error('gesture required'), { name: 'NotAllowedError' })) };
  const context = vm.createContext({ state, transport: {}, document: { createElement: () => audio }, $: () => ({ append() {}, setAttribute() {} }),
    PlaybackReporter: class {}, scopedTransport: transport => transport, retireAudio() {}, savePreferences() {}, refreshQueueView() {}, updateTrackDetails() {}, decorateTrackArt() {}, renderPlaybackState() {}, renderContextLimitNotice() {}, renderProgress() {}, measurePlayer() {},
    setPlayerStatus: value => statuses.push(value), notice() {}, failTrack() {},
  });
  vm.runInContext(playConsumer, context);
  let blocked = 0;
  context.playTrack({ id: 'video000111', title: 'Song', artist: 'Artist' }, false, () => blocked++);
  await Promise.resolve();
  assert.equal(blocked, 1); assert.equal(statuses.at(-1), 'Нажми воспроизведение'); assert.equal(statuses.includes('Играет'), false);
  assert.equal(state.audio, audio); assert.equal(audio.paused, true);
});

test('a newer owned direct link plays immediately while the first import only saves', async () => {
  const pending = deferred(); const owned = { id: 'video000902', title: 'Owned', artist: 'Artist' };
  let posts = 0; const { context, calls } = setup({ tracks: [owned], request: async () => { posts++; return pending.promise; } });
  const first = context.addMusic(result);
  await context.addMusic({ id: owned.id, url: `https://youtu.be/${owned.id}`, title: owned.title });
  pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await first;
  assert.equal(posts, 1); assert.deepEqual(calls.filter(call => call[0] === 'play').map(call => call[1]), [owned.id]);
});

test('a newer choice is queued and supersedes old autoplay, a quiet download does not', async () => {
  const pending = deferred(); let posts = 0;
  for (const play of [true, false]) {
    posts = 0; const slow = deferred();
    const { context, state, calls } = setup({ request: async (_path, body) => { posts++; return body.url.endsWith('902') ? slow.promise : pending.promise; } });
    const first = context.addMusic(result), second = context.addMusic(other, { play });
    pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await first;
    assert.equal(posts, 2); assert.equal(calls.some(call => call[0] === 'play'), !play);
    assert.equal(state.addJobs.get('video000902').active, true);
    state.tracks.push({ id: 'video000902', title: 'Other', artist: 'Artist' });
    slow.resolve({ job: { status: 'done', track_id: 'video000902' } }); await second;
    assert.deepEqual(calls.filter(call => call[0] === 'play').map(call => call[1]), [play ? 'video000902' : 'video000111']);
  }
});

test('resubmitting the same pending link renews autoplay intent without duplicating the job', async () => {
  const pending = deferred(); let posts = 0;
  const { context, calls } = setup({ request: async () => { posts++; return pending.promise; } });
  const first = context.addMusic(result); context.noteMusicSelection();
  await context.addMusic({ ...result, url: 'https://www.youtube.com/watch?v=video000901' });
  pending.resolve({ job: { status: 'done', track_id: 'video000111' } }); await first;
  assert.equal(posts, 1); assert.equal(calls.filter(call => call[0] === 'play').length, 1);
});

test('library response cannot commit across owner/session changes or mismatched returned owner', async () => {
  const refresh = source.slice(source.indexOf('async function refreshLibrary('), source.indexOf('\nfunction actionButton('));
  for (const change of ['owner', 'session', 'cookie']) {
    const pending = deferred(); const owned = [{ id: 'old', artist: 'Old artist' }];
    const state = { userId: '111', csrf: 'csrf1', sessionGeneration: 1, tracks: owned, artistTopics: new Map(), favorites: new Set(), preferences: { context: ['old'], queue: [] } };
    const originalPreferences = state.preferences;
    let renders = 0;
    const context = vm.createContext({ state, request: async () => pending.promise, libraryTracks: tracks => tracks,
      ownedArtistTopics: () => new Map(), $: () => ({ value: '', replaceChildren() {} }), Option: class {}, plural: () => '', validatePreferences,
      refreshQueueView() { renders++; }, renderLibrary() { renders++; }, renderPlaylists() { renders++; },
      authFailed() { state.csrf = null; state.sessionGeneration++; },
    });
    vm.runInContext(refresh, context);
    const loading = context.refreshLibrary();
    if (change === 'owner') { state.userId = '222'; state.csrf = 'csrf2'; state.sessionGeneration++; }
    if (change === 'session') { state.csrf = 'csrf2'; state.sessionGeneration++; }
    pending.resolve({ user: { id: change === 'cookie' ? 222 : 111 }, tracks: [{ id: 'foreign', artist: 'Foreign artist' }], artist_topics: [] });
    const committed = await loading;
    assert.equal(committed, false); assert.equal(state.tracks, owned); assert.equal(state.preferences, originalPreferences); assert.equal(renders, 0);
  }
});

test('import refresh keeps a newer owner library and replacement job entry intact', async () => {
  const pending = deferred();
  const { context, state, calls } = setup({ request: async () => ({ job: { status: 'done', track_id: 'video000111' } }) });
  context.refreshLibrary = async () => pending.promise;
  const first = context.addMusic(result); await Promise.resolve(); await Promise.resolve();
  const replacement = { id: result.id, active: true, owner: '111', message: 'New job' };
  state.addJobs.set(result.id, replacement); state.tracks.push({ id: 'video000111', title: 'Saved', artist: 'Artist' });
  pending.resolve(true); await first;
  assert.equal(state.addJobs.get(result.id), replacement); assert.equal(replacement.active, true); assert.equal(calls.length, 0);
});

test('real import plus library refresh cannot publish owner A data after owner B authentication', async () => {
  const pending = deferred(), entered = deferred();
  const { context, state, calls } = setup({ request: async path => {
    if (path === '/api/library/add') return { job: { status: 'done', track_id: 'video000111' } };
    entered.resolve(); return pending.promise;
  } });
  let renders = 0;
  Object.assign(context, {
    libraryTracks: tracks => tracks, ownedArtistTopics: () => new Map(), $: () => ({ value: '', replaceChildren() {} }), Option: class {}, plural: () => '',
    refreshQueueView() { renders++; }, renderLibrary() { renders++; }, renderPlaylists() { renders++; }, authFailed() { throw new Error('Must not hide the newer owner'); },
  });
  const refresh = source.slice(source.indexOf('async function refreshLibrary('), source.indexOf('\nfunction actionButton('));
  vm.runInContext(refresh, context);
  const adding = context.addMusic(result); await entered.promise;
  const libraryB = [{ id: 'video000222', artist: 'B', title: 'B only' }];
  const preferencesB = { context: ['video000222'], queue: [] };
  state.userId = '222'; state.sessionGeneration++; state.csrf = 'csrfB'; state.tracks = libraryB; state.preferences = preferencesB; state.addJobs.clear();
  pending.resolve({ user: { id: 111 }, tracks: [{ id: 'video000111', title: 'Private A', artist: 'A' }], artist_topics: [] });
  await adding;
  assert.equal(state.tracks, libraryB); assert.equal(state.preferences, preferencesB); assert.equal(calls.length, 0); assert.equal(renders, 0);
});
