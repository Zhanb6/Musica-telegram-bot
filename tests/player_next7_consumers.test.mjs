import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { nextPlayback, validatePreferences } from '../player/static/preferences.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('Clear all upcoming turns off repeat-one without touching current audio; guarded Undo restores it', () => {
  const audio = { paused: false, currentTime: 42 };
  const state = { userId: 'one', sessionGeneration: 2, queueRevision: 8, audio, current: { id: 'a' }, tracks: [{ id: 'a' }, { id: 'b' }], preferences: { queue: ['b', 'b'], context: ['a', 'b'], contextTrack: 'a', repeat: 'one', shuffle: true, sort: 'recent' } };
  const context = vm.createContext({ state, validatePreferences, savePreferences() {}, renderPreferences() {}, renderContextLimitNotice() {}, refreshQueueView() { state.queueRevision++; } });
  vm.runInContext(section('function clearUpcoming(', '\nfunction preferenceKey('), context);
  context.clearUpcoming(); const undo = state.queueUndo;
  assert.equal(state.preferences.repeat, 'off'); assert.equal(nextPlayback(state.preferences, 'a').id, null);
  assert.equal(audio.currentTime, 42); assert.equal(audio.paused, false);
  context.restoreUpcoming(undo); assert.deepEqual(Array.from(state.preferences.queue), ['b', 'b']); assert.equal(state.preferences.repeat, 'one');
  context.clearUpcoming(); const stale = state.queueUndo; state.queueRevision++;
  context.restoreUpcoming(stale); assert.equal(state.preferences.repeat, 'off');
  state.queueRevision--; state.sessionGeneration++; context.restoreUpcoming(stale); assert.equal(state.preferences.queue.length, 0);
});

test('Retry selected queued song uses its retained position and does not consume the next queue request', () => {
  const track = { id: 'a' }, calls = [];
  const state = { current: track, currentFromQueue: true, audio: { currentTime: 25 }, trackErrors: new Map([['a', { position: 23, kind: 'network' }]]), preferences: { queue: ['b', 'b'], context: ['c'] } };
  const context = vm.createContext({ state, noteMusicSelection() {}, playTrack: (...args) => calls.push(args), togglePlay: () => assert.fail('must reload failed media') });
  vm.runInContext(section('function retryTrack(', '\nfunction cleanupQueueDrag('), context);
  context.retryTrack(track); assert.deepEqual(calls, [[track, true, null, 23]]); assert.deepEqual(state.preferences.queue, ['b', 'b']); assert.deepEqual(state.preferences.context, ['c']);
});

test('A late file picker from a closed recognition child cannot start a privacy-sensitive upload', async () => {
  let requests = 0;
  const state = { recognitionEpoch: 4, recognitionIdentity: null, actionView: null, userId: 'new', sessionGeneration: 3, csrf: 'new' };
  const context = vm.createContext({ state, request() { requests++; }, $() { assert.fail('must guard before touching current UI'); }, AbortController, FormData });
  vm.runInContext(section('async function uploadRecognition(', '\nasync function setTrackVisibility('), context);
  await context.uploadRecognition(new Blob(['clip']), 3, { owner: 'old', generation: 2, csrf: 'old' });
  assert.equal(requests, 0);
});

test('Native browser timers are invoked without a coordinator/recorder receiver', async () => {
  for (const [file, className, operation] of [['sync.mjs', 'PreferenceSync', 'value.defer(); value.dispose();'], ['recognition.mjs', 'RecognitionRecorder', 'value.cancel();']]) {
    const module = (await readFile(new URL(`../player/static/${file}`, import.meta.url), 'utf8')).replace(`export class ${className}`, `class ${className}`);
    let calls = 0;
    const timer = function () { assert.notEqual(this?.constructor?.name, className); calls++; return 1; };
    const context = vm.createContext({ setTimeout: timer, clearTimeout: timer });
    vm.runInContext(`${module}\nvar value = new ${className}({read:async()=>null,write:async()=>null}); ${operation}`, context);
    assert.ok(calls > 0);
  }
});

test('Same-owner reauthentication restores paused mini controls and explicit Play rebuilds the abandoned reporter', async () => {
  let plays = 0, rebuilt = 0;
  const audio = { paused: false, play() { plays++; }, pause() { this.paused = true; } };
  const reporter = { disabled: false, abandon() { this.disabled = true; } };
  const state = { userId: '777', sessionGeneration: 1, csrf: 'old', audio, reporter, current: { id: 'a' }, tracks: [], addJobs: new Map(), visibilityJobs: new Map(), preferences: { sort: 'recent' } };
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, { hidden: true }); return nodes.get(id); };
  const context = vm.createContext({ state, $, telegram: { initData: 'signed' }, recordResume() {}, cancelRecognition() {},
    request: async path => path === '/api/auth' ? { csrf: 'new', user: { id: 777 } } : path === '/api/favorites' ? { track_ids: [] } : { playlists: [] },
    refreshLibrary: async () => true, restorePreferences() {}, connectPlayerState: async () => {}, readSearchRecents: () => [], searchStorage: () => null,
    renderSearchRecents() {}, renderDiscover() {}, readResume: () => null, renderPreferences() {}, renderLibrary() {}, renderPlaybackState() {}, measurePlayer() {},
    noteMusicSelection() {}, retryTrack: track => { assert.equal(track, state.current); rebuilt++; }, notice() {},
  });
  vm.runInContext(section('async function initialize(', '\nasync function connectPlayerState(') + 'function restoreListening() {} function renderDownloadMode() {}' + section('function togglePlay(', '\nfunction openFullPlayer('), context);
  await context.initialize(); assert.equal(state.csrf, 'new'); assert.equal(audio.paused, true); assert.equal(plays, 0); assert.equal($('now-playing').hidden, false);
  context.togglePlay(); assert.equal(rebuilt, 1); assert.equal(plays, 0);
});

test('History consumes the opaque page cursor, deduplicates entries and fences a late old-owner page', async () => {
  const history = { items: [], cursor: null, request: 0, loaded: false, pending: false, error: '' };
  const state = { userId: '777', sessionGeneration: 1, history }; const paths = [];
  let release; let count = 0;
  const context = vm.createContext({ state, renderHistory() {}, request: async path => { paths.push(path); count++; if (count === 1) return { items: [{ id: 'a' }], next_cursor: 'opaque+/=' }; if (count === 2) return { items: [{ id: 'a' }, { id: 'b' }], next_cursor: 'later' }; return new Promise(resolve => { release = resolve; }); } });
  vm.runInContext(section('async function loadHistory(', '\nfunction mixSeed('), context);
  await context.loadHistory(); await context.loadHistory(); assert.equal(paths[1], '/api/history?limit=20&before=opaque%2B%2F%3D'); assert.deepEqual(history.items.map(x => x.id), ['a', 'b']);
  const pending = context.loadHistory(); state.userId = '222'; state.sessionGeneration++; release({ items: [{ id: 'foreign' }], next_cursor: null }); await pending;
  assert.deepEqual(history.items.map(x => x.id), ['a', 'b']);
});

test('queue capacity rejects request501 without dropping existing requests; legacy oversize can shrink and context retains selected anchor', () => {
  const tracks = Array.from({ length: 601 }, (_, i) => ({ id: `song-${i}` })); const notices = []; let saves = 0;
  const state = { tracks, preferences: { queue: Array(500).fill('song-0'), context: [], contextTrack: null, repeat: 'off' } };
  const context = vm.createContext({ state, PREFERENCE_LIMIT: 500, validatePreferences, shuffledQueue: x => x, notice: text => notices.push(text), renderContextLimitNotice() {}, savePreferences: () => saves++, refreshQueueView() {} });
  vm.runInContext(section('function setContext(', '\nfunction renderPreferences('), context);
  const original = state.preferences.queue; context.setManualQueue([...original, 'song-1']); assert.equal(state.preferences.queue, original); assert.equal(saves, 0); assert.match(notices.at(-1), /500/);
  state.preferences.queue = Array(502).fill('song-0'); context.setManualQueue(Array(501).fill('song-0')); assert.equal(state.preferences.queue.length, 501); context.setManualQueue(Array(500).fill('song-0')); assert.equal(state.preferences.queue.length, 500);
  context.setContext(tracks.map(t => t.id), false, 'song-600'); assert.equal(state.preferences.context.length, 500); assert.equal(state.preferences.contextTrack, 'song-600'); assert.ok(state.preferences.context.includes('song-600')); assert.match(notices.at(-1), /включая выбранную/);
});

test('turning shuffle off restores the original order, also after reopening', () => {
  const ids = ['a', 'b', 'c', 'd']; const stored = new Map();
  const state = { userId: '7', tracks: ids.map(id => ({ id })), preferences: { queue: [], context: [], contextTrack: null, shuffle: false, repeat: 'off', sort: 'recent' } };
  const context = vm.createContext({ state, PREFERENCE_LIMIT: 500, validatePreferences, shuffledQueue: (queue, current) => [current, ...queue.filter(id => id !== current).reverse()], notice() {}, renderContextLimitNotice() {}, savePreferences() {}, refreshQueueView() {}, renderPreferences() {},
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } });
  vm.runInContext(section('function setContext(', '\nfunction renderPreferences(') + section('function toggleShuffle(', "\n$('shuffle')"), context);
  const order = () => Array.from(state.preferences.context);
  context.setContext(ids, true, 'b'); context.toggleShuffle(); assert.deepEqual(order(), ['b', 'd', 'c', 'a']);
  state.contextOrder = null; context.toggleShuffle();
  assert.deepEqual(order(), ids); assert.equal(state.preferences.contextTrack, 'b');
  state.preferences.shuffle = true; context.setContext(ids, true, 'c'); assert.deepEqual(order(), ['c', 'd', 'b', 'a']);
  context.toggleShuffle(); assert.deepEqual(order(), ids);
  // A cleared queue stays empty; a collection from another device gets no extra songs.
  for (const other of [[], ['c', 'a']]) { state.preferences = { ...state.preferences, shuffle: true, context: other, contextTrack: null }; context.toggleShuffle(); assert.deepEqual(order(), [...other].sort()); context.setContext(ids); }
});

test('shuffle off with more than500 songs restores the collection but never adds songs from another one', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `s${i}`);
  const state = { userId: '7', tracks: ids.map(id => ({ id })), preferences: { queue: [], context: [], contextTrack: null, shuffle: true, repeat: 'off', sort: 'recent' } };
  const context = vm.createContext({ state, PREFERENCE_LIMIT: 500, validatePreferences, shuffledQueue: (queue, current) => [current, ...queue.filter(id => id !== current).reverse()], notice() {}, renderContextLimitNotice() {}, savePreferences() {}, refreshQueueView() {}, renderPreferences() {}, localStorage: { getItem() { throw new Error('off'); }, setItem() { throw new Error('off'); } } });
  vm.runInContext(section('function setContext(', '\nfunction renderPreferences(') + section('function toggleShuffle(', "\n$('shuffle')"), context);
  const order = () => Array.from(state.preferences.context);
  context.setContext(ids, true, 's1'); assert.equal(order().includes('s2'), false);
  state.tracks = state.tracks.filter(track => track.id !== 's999'); state.preferences = validatePreferences(state.preferences, state.tracks);
  context.toggleShuffle(); assert.equal(order().length, 500); assert.equal(order()[order().indexOf('s1') + 1], 's2');
  state.preferences.shuffle = true; context.setContext(ids, true, 's1');
  const synced = ids.filter((_, i) => i % 2 === 0); state.preferences = { ...state.preferences, context: [...synced].reverse(), contextTrack: 's0' };
  context.toggleShuffle(); assert.deepEqual(order(), synced);
  state.preferences.shuffle = true; context.setContext(['s1', 's2', 's3', 's4'], true, 's1');
  state.preferences.context = ['s1', 's4', 's2']; context.toggleShuffle(); assert.deepEqual(order(), ['s1', 's2', 's4']);
});

test('actual422 media diagnosis shows Telegram20MB reason and does not overwrite a newer failure', async () => {
  const track = { id: 'a' }, failure = { message: 'generic' };
  const state = { userId: '777', sessionGeneration: 1, csrf: 'token', trackErrors: new Map([['a', failure]]) };
  const context = vm.createContext({ state, request: async () => { throw Object.assign(new Error(), { status: 422 }); }, renderTrackFailure() {} });
  vm.runInContext(section('async function diagnoseTrack(', '\nfunction retryTrack('), context);
  await context.diagnoseTrack(track, failure); assert.match(failure.message, /Telegram.*20 МБ/);
  const current = { message: 'current' }; state.trackErrors.set('a', current); await context.diagnoseTrack(track, failure); assert.equal(current.message, 'current');
});

test('full-player errors and Retry belong to displayed preview, mini keeps current error', () => {
  const a = { id: 'a' }, b = { id: 'b' }, nodes = new Map(), plays = [], contexts = [];
  const $ = id => { if (!nodes.has(id)) nodes.set(id, { addEventListener(_type, callback) { this.click = callback; } }); return nodes.get(id); };
  const state = { current: a, preview: b, previewContext: ['a', 'b'], trackErrors: new Map([['a', { message: 'FailureA' }]]) };
  const context = vm.createContext({ state, $, document: { querySelectorAll: () => [] }, measurePlayer() {}, retryTrack: t => plays.push(t.id), setContext: (...args) => contexts.push(args) });
  vm.runInContext(section('function renderTrackFailure(', '\nfunction failTrack(') + section("$('full-retry').addEventListener", "\n$('sync-remote')"), context);
  context.renderTrackFailure(); assert.equal($('player-error').hidden, false); assert.equal($('full-error').hidden, true); $('full-retry').click(); assert.deepEqual(plays, []);
  state.trackErrors.set('b', { message: 'FailureB' }); context.renderTrackFailure(); assert.equal($('full-error-message').textContent, 'FailureB'); $('full-retry').click(); assert.deepEqual(plays, ['b']); assert.equal(contexts[0][2], 'b'); assert.equal($('player-error-message').textContent, 'FailureA');
});

test('backgrounding closes cancelled recognition; old handlers are inert and reopening provides working Record and upload', () => {
  const nodes = new Map(), events = new Map(); let starts = 0, uploads = 0, cancellations = 0;
  class Node { constructor() { this.events = {}; this.open = true; } set id(value) { nodes.set(value, this); } append() {} replaceChildren() {} addEventListener(name, fn) { this.events[name] = fn; } setAttribute() {} }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  const state = { userId: '777', csrf: 'token', sessionGeneration: 1, recognitionEpoch: 0 };
  class Recorder { start() { starts++; } cancel() { cancellations++; } }
  const document = { visibilityState: 'hidden', createElement: () => new Node(), addEventListener: (name, fn) => events.set(name, fn) };
  const context = vm.createContext({ state, $, document, RecognitionRecorder: Recorder, textElement: () => new Node(), openActions: () => { $('action-dialog').open = true; return new Node(); }, closeSheet: node => { node.open = false; }, uploadRecognition: () => uploads++, noteMusicSelection() {}, recordResume() {}, cleanupQueueDrag() {} });
  vm.runInContext(section('function cancelRecognition(', '\nasync function uploadRecognition(') + section("document.addEventListener('visibilitychange'", "\n$('hidden-filter')"), context);
  context.openRecognition(); const oldFile = $('recognition-file'); $('recognition-record').events.click(); assert.equal(starts, 1);
  events.get('visibilitychange')(); assert.equal($('action-dialog').open, false); oldFile.files = [{}]; oldFile.events.change(); assert.equal(uploads, 0);
  context.openRecognition(); $('recognition-record').events.click(); assert.equal(starts, 2); const file = $('recognition-file'); file.files = [{}]; file.events.change(); assert.equal(uploads, 1); assert.ok(cancellations >= 2);
});

test('actual collection and late-row playback keep the500 disclosure in player UI after playTrack hides old notices', () => {
  const tracks = Array.from({ length: 601 }, (_, i) => ({ id: `song-${i}`, title: `Song${i}`, artist: 'Artist' }));
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, { hidden: true, append() {}, setAttribute() {} }); return nodes.get(id); };
  const state = { tracks, collectionTracks: tracks, csrf: 'token', generation: 0, sessionGeneration: 1, userId: '777', musicIntent: 1, trackErrors: new Map(), addJobs: new Map(), preferences: { queue: [], context: [], contextTrack: null, shuffle: false } };
  const context = vm.createContext({ state, $, PREFERENCE_LIMIT: 500, validatePreferences, shuffledQueue: x => x, notice: message => { $('notice').hidden = false; $('notice').textContent = message; }, collectionIsCurrent: () => false, noteMusicSelection() {}, togglePlay() {}, savePreferences() {}, refreshQueueView() {}, retireAudio() {}, scopedTransport: t => t, transport: {}, PlaybackReporter: class {}, document: { createElement: () => ({ setAttribute() {}, addEventListener() {}, play: () => Promise.resolve() }) }, updateTrackDetails() {}, decorateTrackArt() {}, setPlayerStatus() {}, renderPlaybackState() {}, renderProgress() {}, measurePlayer() {} });
  vm.runInContext(section('function playCollection(', '\nfunction renderPlaybackState(') + section('function setContext(', '\nfunction renderPreferences(') + section('function playTrack(', '\nfunction togglePlay(') + section('function renderContextLimitNotice(', '\nfunction recordResume('), context);
  context.playCollection(); assert.equal(state.preferences.context.length, 500); assert.equal($('context-limit-notice').hidden, false); assert.match($('context-limit-notice').textContent, /500/);
  context.setContext(tracks.map(t => t.id), false, 'song-600'); context.playTrack(tracks[600]); assert.equal(state.current.id, 'song-600'); assert.equal(state.preferences.contextTrack, 'song-600'); assert.equal($('full-context-limit-notice').hidden, false); assert.equal($('notice').hidden, false);
  context.setContext(['song-600'], false, 'song-600'); assert.equal($('context-limit-notice').hidden, true);
});

test('library availability recovery updates actual pending sync and owner-local preferences; bootstrap does not overwrite legacy', async () => {
  const { PreferenceSync } = await import('../player/static/sync.mjs');
  const stored = new Map(); const storage = { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) };
  const prefs = { queue: ['a'], context: ['a', 'b'], contextTrack: 'a', shuffle: false, repeat: 'off', sort: 'recent' };
  const sync = new PreferenceSync({ read: async () => ({ revision: 1, preferences: { ...prefs, queue: [] } }), write: async body => { if (body.preferences.context.includes('b')) throw Object.assign(new Error('unsupported B'), { status: 400 }); return { revision: 2, preferences: body.preferences }; }, schedule: () => 0, cancel() {} });
  await sync.connect(prefs); sync.edit(prefs); await sync.flush();
  const state = { userId: '777', sessionGeneration: 1, csrf: 'token', preferences: prefs, tracks: [{ id: 'a' }, { id: 'b' }], sync };
  const node = { value: '', replaceChildren() {} };
  const context = vm.createContext({ state, $: () => node, localStorage: storage, request: async () => ({ user: { id: '777' }, tracks: [{ id: 'a', artist: 'Artist' }, { id: 'b', artist: 'Artist', supported: false }] }), libraryTracks: x => x, ownedArtistTopics: () => new Map(), Option: class {}, plural: () => '', validatePreferences, refreshQueueView() {}, renderLibrary() {}, renderPlaylists() {}, renderContextLimitNotice() {}, PREFERENCE_LIMIT: 500, notice() {} });
  vm.runInContext(section('async function refreshLibrary(', '\nfunction actionButton(') + section('function preferenceKey(', '\nfunction setContext('), context);
  await context.refreshLibrary(); assert.deepEqual(Array.from(sync.pending.context), ['a']); assert.deepEqual(JSON.parse(stored.get('musica.player.v2.777')).context, ['a']); await sync.flush(); assert.equal(sync.dirty, false);
  // initialize disposes the old coordinator BEFORE its first refresh, then restores owner-local data.
  sync.dispose(); stored.set('musica.player.v2.777', JSON.stringify({ ...prefs, context: ['a'], queue: ['a', 'a'] })); state.preferences = { ...prefs, context: ['foreign'] };
  await context.refreshLibrary(); context.restorePreferences(); assert.deepEqual(Array.from(state.preferences.queue), ['a', 'a']); assert.deepEqual(JSON.parse(stored.get('musica.player.v2.777')).queue, ['a', 'a']);
});

test('idle resume flush preserves real activity time; explicit playing, paused seek and completion update it', async () => {
  const { newestResume, ownedResume } = await import('../player/static/resume.mjs');
  const tracks = [{ id: 'a', duration_seconds: 100 }, { id: 'b', duration_seconds: 100 }];
  const state = { userId: '777', hasPlayedCurrent: true, current: tracks[0], tracks, audio: { currentTime: 10, duration: 100, paused: true, ended: false }, localResume: { track_id: 'a', position: 10, duration: 100, completed: false, updated_at: '2026-11-29T12:00:00Z' } };
  class FixedDate extends Date { constructor(...args) { super(...(args.length ? args : ['2026-11-29T14:00:00Z'])); } }
  const context = vm.createContext({ state, Date: FixedDate, writeResume() {}, searchStorage: () => null, ownedResume, playbackPosition: () => state.audio.currentTime });
  vm.runInContext(section('function recordResume(', '\nfunction renderContinue('), context);
  const remote = { track_id: 'b', position: 50, updated_at: '2026-11-29T13:00:00Z' };
  for (let i = 0; i < 3; i++) context.recordResume(true);
  assert.equal(state.localResume.updated_at, '2026-11-29T12:00:00Z'); assert.equal(newestResume(remote, state.localResume, tracks).track_id, 'b');
  context.recordResume(true, false, true); assert.equal(state.localResume.updated_at, '2026-11-29T14:00:00.000Z');
  state.localResume.updated_at = '2026-11-29T12:00:00Z'; state.audio.currentTime = 11; context.recordResume(true); assert.equal(state.localResume.position, 11); assert.equal(state.localResume.updated_at, '2026-11-29T14:00:00.000Z');
  state.localResume.updated_at = '2026-11-29T12:00:00Z'; context.recordResume(true, true); assert.equal(state.localResume.completed, true); assert.equal(state.localResume.updated_at, '2026-11-29T14:00:00.000Z');
});

for (const child of ['history', 'mix']) test(`new-owner initialization removes private ${child} DOM/handlers and projects a new root before reveal`, async () => {
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, { hidden: true, value: '', dataset: {}, children: [], setAttribute() {}, replaceChildren(...children) { this.children = children; this.textContent = ''; } }); return nodes.get(id); };
  const privateButton = { onclick: () => assert.fail('old-owner callback must be detached') };
  $(`${child}-view`).hidden = false; $(`${child}-list`).textContent = 'Private777 song'; $(`${child}-list`).children = [privateButton];
  $('playlist-list').textContent = 'Private777 playlist'; $('track-rankings').textContent = 'Private777 stats';
  let revealed = false;
  Object.defineProperty($('app'), 'hidden', { get: () => !revealed, set: hidden => { revealed = !hidden; if (revealed) { assert.equal($(`${child}-view`).hidden, true); assert.equal($(`${child}-list`).textContent, ''); assert.equal($(`${child}-list`).children.includes(privateButton), false); } } });
  const state = { userId: '777', csrf: 'old', sessionGeneration: 1, statsRequest: 4, libraryChild: child, tab: 'library', selectedArtist: 'Private777artist', selectedPlaylist: 'Private777playlist', onlyFavorites: true, addJobs: new Map(), visibilityJobs: new Map(), trackErrors: new Map(), history: { items: [{ id: 'private' }] }, mix: { ids: ['private'] }, preferences: { sort: 'recent' } };
  const context = vm.createContext({ state, $, telegram: { initData: 'signed333' }, compactSearchRestore: null, document: { querySelectorAll: () => [] },
    recordResume() {}, cancelRecognition() {}, closeSheet() {}, measurePlayer() {}, syncSystemMedia() {}, noteMusicSelection() {},
    request: async path => path === '/api/auth' ? { csrf: 'new', user: { id: 333 } } : path === '/api/favorites' ? { track_ids: [] } : { playlists: [] }, refreshLibrary: async () => { state.tracks = []; return true; }, restorePreferences() {}, connectPlayerState: async () => {}, readSearchRecents: () => [], searchStorage: () => null, renderSearchRecents() {}, renderDiscover() {}, readResume: () => null, renderPreferences() {}, renderLibrary() {}, renderPlaybackState() {}, renderPlaylists() {}, renderHistory() {}, renderMix() {}, syncBackButton() {}, scrollPageTo() {},
  });
  vm.runInContext(section('function authFailed(', '\nasync function request(') + section('function resetOwnerPresentation(', '\nasync function connectPlayerState(') + 'function restoreListening() {} function renderDownloadMode() {}' + section('function switchTab(', '\nfunction updateTelegramInsets('), context);
  context.authFailed('expired'); await context.initialize(); assert.equal(state.userId, '333'); assert.equal(revealed, true); assert.equal(state.tab, 'library'); assert.equal(state.libraryChild, null); assert.equal($('library-view').hidden, false); assert.equal($('playlist-list').textContent, ''); assert.equal($('track-rankings').textContent, ''); assert.equal(state.selectedArtist, null); assert.equal(state.selectedPlaylist, null); assert.equal(state.onlyFavorites, false); assert.equal(state.statsRequest, 5);
});
