import test from 'node:test';
import { matchesSearch } from '../player/static/discovery.mjs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { validatePreferences, nextPlayback } from '../player/static/preferences.mjs';
import { youtubeCover } from '../player/static/artwork.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const section = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));
function fixture({ queue = ['b', 'b'], repeat = 'off', playResults = [] } = {}) {
  const tracks = ['a', 'b', 'c'].map(id => ({ id, title: id, artist: 'Artist' }));
  const state = { csrf: 'token', userId: '777', sessionGeneration: 1, generation: 0, preferences: { queue, context: ['a', 'c'], contextTrack: 'a', repeat, shuffle: false, sort: 'recent' }, tracks, trackErrors: new Map(), addJobs: new Map(), musicIntent: 0 };
  const requests = [], reporters = [], audios = [], statuses = [], media = { handlers: {}, setActionHandler(name, fn) { this.handlers[name] = fn; }, setPositionState() {} };
  class Audio {
    constructor() { this.listeners = new Map(); this.currentTime = 0; this.duration = 70; this.readyState = 4; this.playbackRate = 1; this.paused = true; this.ended = false; this.error = null; this.activated = false; this.plays = 0; }
    set src(value) { this._src = value; this.currentTime = 0; this.ended = false; this.paused = true; this.error = null; }
    get src() { return this._src; }
    setAttribute() {} removeAttribute() {} load() {} remove() { this.removed = true; }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    emit(type) { for (const fn of [...(this.listeners.get(type) || [])]) fn(); }
    play() { this.plays++; if (!this.activated && audios.length > 1) return Promise.reject(Object.assign(new Error('new unactivated element'), { name: 'NotAllowedError' })); this.activated = true; this.paused = false; return playResults.length ? playResults.shift() : Promise.resolve(); }
    pause() { this.paused = true; this.emit('pause'); }
    finish() { this.currentTime = 70; this.ended = true; this.paused = true; this.emit('pause'); this.emit('ended'); }
  }
  class Reporter { constructor(id, _transport, options) { this.id = id; this.options = options; this.events = []; reporters.push(this); } sample() {} playing() { this.events.push('playing'); } transition(type) { this.events.push(type); } close() { this.events.push('closed'); } progress() { this.events.push('progress'); } }
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, { hidden: false, append() {}, setAttribute() {} }); return nodes.get(id); };
  const context = vm.createContext({ state, $, youtubeCover, squareCover: async () => null, navigator: { mediaSession: media }, MediaMetadata: class { constructor(data) { Object.assign(this, data); } }, document: { createElement: () => { const a = new Audio(); audios.push(a); return a; } }, transport: {}, scopedTransport: x => x, PlaybackReporter: Reporter, validatePreferences, nextPlayback,
    recordResume() {}, savePreferences() {}, refreshQueueView() {}, updateTrackDetails() {}, decorateTrackArt() {}, renderPlaybackState() {}, renderProgress() {}, measurePlayer() {}, setPlayerStatus: s => statuses.push(s), notice() {}, failTrack() {}, request: async (path, _body, options) => { requests.push([path, options.method]); return {}; },
  });
  vm.runInContext(section('function noteMusicSelection(', '\nfunction trackRow(') + section('function retireAudio(', '\nfunction openFullPlayer(') + section('function resumeBackgroundPlayback(', '\nfunction ranking('), context);
  return { requests, context, state, tracks, reporters, audios, statuses, media };
}

test('natural next retains the activated media element, closes old reporter and consumes one duplicate request only', async () => {
  const f = fixture(); f.context.playTrack(f.tracks[0]); const a = f.state.audio; a.emit('playing'); const retiredEnded = [...a.listeners.get('ended')][0];
  a.finish(); await Promise.resolve(); assert.equal(f.audios.length, 1); assert.equal(f.state.audio, a); assert.equal(a.removed, undefined); assert.equal(f.state.current.id, 'b'); assert.deepEqual(Array.from(f.state.preferences.queue), ['b']); assert.equal(f.reporters[0].events.includes('ended'), true); assert.equal(f.reporters[0].events.includes('closed'), true);
  retiredEnded(); a.emit('ended'); assert.equal(f.state.preferences.queue.length, 1); assert.equal(f.reporters.length, 2);
  a.emit('playing'); a.finish(); assert.equal(f.state.current.id, 'b'); assert.equal(f.state.preferences.queue.length, 0); assert.equal(f.audios.length, 1);
});

test('repeat-one and repeat-all handoffs reuse the same grant; delayed end reactivation is once-only and never resumes user pause', () => {
  for (const repeat of ['one', 'all']) {
    const f = fixture({ queue: [], repeat }); f.context.playTrack(f.tracks[0]); const audio = f.state.audio; audio.emit('playing');
    audio.currentTime = 70; audio.paused = true; audio.ended = true; f.context.resumeBackgroundPlayback();
    assert.equal(f.state.current.id, repeat === 'one' ? 'a' : 'c'); assert.equal(f.audios.length, 1); f.context.resumeBackgroundPlayback(); assert.equal(f.reporters.length, 2);
    audio.emit('playing'); f.context.togglePlay(); assert.equal(audio.paused, true); const count = audio.plays; audio.ended = true; f.context.resumeBackgroundPlayback(); assert.equal(audio.plays, count);
  }
});

test('old session completion and stale source events cannot play another track or create false playing credits', () => {
  const f = fixture(); f.context.playTrack(f.tracks[0]); const a = f.state.audio; a.emit('playing'); const oldFinish = f.state.finishPlayback;
  f.context.playTrack(f.tracks[2]); a.readyState = 0; a.emit('playing'); a.emit('error'); a.emit('ended'); assert.equal(f.state.hasPlayedCurrent, false); assert.equal(f.reporters.at(-1).events.length, 0); assert.equal(f.state.preferences.queue.length, 2);
  a.readyState = 4; a.emit('playing'); f.state.sessionGeneration++; a.ended = true; oldFinish(); f.context.resumeBackgroundPlayback(); assert.equal(f.reporters.length, 2); assert.equal(f.state.preferences.queue.length, 2);
});

test('system controls use current owned playback, keep paused media paused on playless reactivation and clear metadata on logout', () => {
  const f = fixture(); f.context.bindSystemMediaControls(); f.media.handlers.nexttrack(); assert.equal(f.audios.length, 0);
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.context.syncSystemMedia(); assert.equal(f.media.metadata.title, 'a'); assert.equal(f.media.playbackState, 'playing');
  f.media.handlers.pause(); assert.equal(f.state.audio.paused, true); assert.equal(f.state.allowAutoAdvance, false); f.media.handlers.play(); assert.equal(f.state.audio.paused, false);
  f.media.handlers.seekto({ seekTime: 12 }); assert.equal(f.state.audio.currentTime, 12); f.media.handlers.nexttrack(); assert.equal(f.state.current.id, 'b'); f.state.audio.emit('playing'); f.context.syncSystemMedia(); assert.equal(f.media.metadata.title, 'b');
  f.state.csrf = null; f.context.syncSystemMedia(); assert.equal(f.media.metadata, null); assert.equal(f.media.playbackState, 'none'); const count = f.reporters.length; f.media.handlers.nexttrack(); assert.equal(f.reporters.length, count);
});

test('lock screen gets the cover and refreshes it for a song with the same title', () => {
  const f = fixture(); const song = id => ({ id, title: 'Same', artist: 'Artist', supported: true });
  f.state.csrf = 'csrf'; f.state.current = song('video000001'); f.state.audio = { paused: false, currentTime: 0 };
  f.context.syncSystemMedia(); const first = f.media.metadata; assert.equal(first.artwork[0].src, 'https://i.ytimg.com/vi/video000001/mqdefault.jpg');
  f.context.syncSystemMedia(); assert.equal(f.media.metadata, first);
  f.state.current = song('video000002'); f.context.syncSystemMedia(); assert.equal(f.media.metadata.artwork[0].src, 'https://i.ytimg.com/vi/video000002/mqdefault.jpg');
  f.state.current = song('not a video'); f.context.syncSystemMedia(); assert.equal(f.media.metadata.artwork.length, 0);
});

test('lock screen swaps the wide cover for a square one once, and ignores a late cover of the previous song', async () => {
  const f = fixture(), waiting = {}; let calls = 0; const song = id => ({ id, title: id, artist: 'Artist', supported: true });
  f.context.squareCover = id => { calls++; return new Promise(resolve => { waiting[id] = () => resolve({ src: `data:${id}`, sizes: '512x512' }); }); };
  f.state.csrf = 'csrf'; f.state.audio = { paused: false, currentTime: 0 };
  f.state.current = song('video000001'); f.context.syncSystemMedia(); f.context.syncSystemMedia(); assert.equal(calls, 1);
  f.state.current = song('video000002'); f.context.syncSystemMedia();
  waiting.video000001(); await new Promise(setImmediate); assert.match(f.media.metadata.artwork[0].src, /video000002\/mqdefault/);
  waiting.video000002(); await new Promise(setImmediate); const { src, sizes } = f.media.metadata.artwork[0]; assert.equal(src, 'data:video000002'); assert.equal(sizes, '512x512');
  f.context.syncSystemMedia(); assert.equal(calls, 2); assert.equal(f.media.metadata.artwork[0].src, 'data:video000002');
});

test('pagehide reports progress while real audio continues and pause only when media actually pauses', () => {
  const f = fixture(); const events = {}; f.context.window = { addEventListener: (type, fn) => { events[type] = fn; } }; f.context.cancelRecognition = () => {}; f.context.cleanupQueueDrag = () => {}; f.context.closeSheet = () => {};
  vm.runInContext(section("window.addEventListener('pagehide'", "\nwindow.addEventListener('pageshow'"), f.context);
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); events.pagehide(); assert.equal(f.reporters[0].events.at(-1), 'progress'); assert.equal(f.state.audio.paused, false);
  f.state.audio.pause(); events.pagehide(); assert.equal(f.reporters[0].events.at(-1), 'pause');
});

test('native play is invoked before queue/library paint and an old rejected play cannot mark the new selection blocked', async () => {
  let reject; const first = new Promise((_resolve, fail) => { reject = fail; }); const f = fixture({ playResults: [first] });
  f.context.refreshQueueView = () => { assert.ok(f.state.audio.plays > 0); };
  f.context.playTrack(f.tracks[0]); f.context.playTrack(f.tracks[2]); f.state.audio.emit('playing');
  reject(Object.assign(new Error('old blocked play'), { name: 'NotAllowedError' })); await Promise.resolve();
  assert.equal(f.state.current.id, 'c'); assert.equal(f.statuses.at(-1), 'Играет'); assert.equal(f.audios.length, 1);
});

test('explicit replay of a finished final song starts a fresh reporter on the retained element without consuming queue', () => {
  const f = fixture({ queue: [] }); f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.state.preferences.context = ['a']; f.state.audio.finish();
  assert.equal(f.state.audio.ended, true); f.context.togglePlay(); assert.equal(f.state.current.id, 'a'); assert.equal(f.state.audio.currentTime, 0); assert.equal(f.reporters.length, 2); assert.equal(f.audios.length, 1);
});

test('unchanged filtered rows retain DOM/context, changed order and new-owner metadata rebuild it', () => {
  const nodes = new Map(); class Node { constructor() { this.value = ''; this.children = []; } append(...items) { this.children.push(...items); } replaceChildren(...items) { this.children = items.flatMap(item => item.children || [item]); } }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  const tracks = [{ id: 'a', title: 'SongZ', artist: 'Artist' }, { id: 'b', title: 'SongA', artist: 'Artist' }]; let creates = 0;
  const state = { tab: 'library', tracks, preferences: { sort: 'recent' }, artistTopics: new Map(), favorites: new Set(), selectedArtist: null };
  const context = vm.createContext({ state, $, document: { createDocumentFragment: () => new Node(), createTextNode: text => ({ text }) }, groupArtists: () => [], trackRow: (track, queue) => { creates++; return { track, ids: queue.map(t => t.id) }; }, icon: () => ({}), plural: () => '', syncBackButton() {}, renderCollectionHeader() {}, matchesSearch });
  vm.runInContext(section('function renderLibrary(', '\nfunction renderCollectionHeader('), context);
  context.renderLibrary(); const first = $('track-list').children[0]; $('search').value = 'Song'; context.renderLibrary(); assert.equal(creates, 2); assert.equal($('track-list').children[0], first);
  state.preferences.sort = 'title'; context.renderLibrary(); assert.equal(creates, 4); assert.deepEqual(Array.from($('track-list').children[0].ids), ['b', 'a']);
  state.tracks = tracks.map(t => ({ ...t, title: t.title + ' NewOwner' })); context.renderLibrary(); assert.equal(creates, 6); assert.match($('track-list').children[0].track.title, /NewOwner/); assert.notEqual($('track-list').children[0], first);
});

test('unsupported system controls are optional and per-action errors do not prevent other handlers', () => {
  const f = fixture(); f.context.navigator.mediaSession = null; assert.doesNotThrow(() => { f.context.bindSystemMediaControls(); f.context.syncSystemMedia(); });
  f.context.navigator.mediaSession = f.media; f.media.setActionHandler = function (name, fn) { if (name === 'nexttrack') throw new Error('unsupported'); this.handlers[name] = fn; };
  f.context.bindSystemMediaControls(); assert.equal(typeof f.media.handlers.play, 'function'); assert.equal(typeof f.media.handlers.seekto, 'function');
});

test('song buttons are set again once per song when audio starts, with skip buttons switched off', () => {
  const f = fixture(), calls = []; f.media.setActionHandler = function (name, fn) { calls.push([name, fn]); this.handlers[name] = fn; };
  const nextSet = () => calls.filter(([name, fn]) => name === 'nexttrack' && fn).length;
  f.context.bindSystemMediaControls(); assert.equal(nextSet(), 1);
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.state.audio.emit('playing'); assert.equal(nextSet(), 2);
  assert.equal(f.media.handlers.seekforward, null); assert.equal(f.media.handlers.seekbackward, null);
  f.media.handlers.nexttrack(); assert.equal(f.state.current.id, 'b'); f.state.audio.emit('playing'); assert.equal(nextSet(), 3);
});

test('playing warms the next song once and broken songs are skipped only in unattended playback', () => {
  const f = fixture({ queue: [] }); f.context.playTrack(f.tracks[0]); const audio = f.state.audio;
  audio.emit('playing'); audio.emit('playing'); assert.deepEqual(f.requests, [['/api/media/c', 'HEAD']]);
  f.context.playTrack(f.tracks[0]); audio.error = { code: 4 }; audio.emit('error'); assert.equal(f.state.current.id, 'a');
  f.state.preferences.repeat = 'all'; audio.error = null; audio.emit('playing'); audio.finish(); assert.equal(f.state.current.id, 'c');
  const started = f.reporters.length;
  for (let i = 0; i < 10; i++) { audio.error = { code: 4 }; audio.emit('error'); }
  assert.equal(f.reporters.length - started, 3);
});

test('a media reset caused by another sound keeps the position, a real seek to the start does not', () => {
  const f = fixture(); f.context.playTrack(f.tracks[0]); const audio = f.state.audio;
  audio.emit('playing'); audio.currentTime = 42; audio.emit('timeupdate');
  audio.currentTime = 0; audio.pause(); assert.equal(f.context.playbackPosition(), 42);
  audio.emit('timeupdate'); assert.equal(audio.currentTime, 42);
  audio.currentTime = 0; audio.emit('loadedmetadata'); assert.equal(audio.currentTime, 42);
  audio.currentTime = 0; audio.emit('seeking'); audio.emit('timeupdate'); audio.emit('seeked'); assert.equal(audio.currentTime, 0);
  f.context.playTrack(f.tracks[2]); audio.emit('loadedmetadata'); assert.equal(audio.currentTime, 0);
});

test('a live WebKit clock that advances between reads never makes the player seek', () => {
  const f = fixture(); f.context.playTrack(f.tracks[0]); const audio = f.state.audio; let clock = 10, seeks = 0;
  Object.defineProperty(audio, 'currentTime', { get: () => clock += .001, set: () => seeks++ });
  audio.emit('loadedmetadata'); audio.emit('playing'); for (let i = 0; i < 20; i++) audio.emit('timeupdate');
  assert.equal(seeks, 0);
});

test('a reopened player restores the song paused at its position without touching the queue', async () => {
  const { ownedResume } = await import('../player/static/resume.mjs');
  const f = fixture(); Object.assign(f.context, { ownedResume }); let saves = 0; f.context.savePreferences = () => saves++;
  vm.runInContext(section('function restoreListening(', '\nfunction renderTrackFailure('), f.context);
  f.state.resume = { track_id: 'c', position: 30, duration: 70 };
  f.context.restoreListening(); const audio = f.state.audio;
  assert.equal(audio.plays, 0); assert.equal(saves, 0); assert.equal(f.state.preferences.contextTrack, 'a');
  assert.equal(f.state.current.id, 'c'); assert.equal(f.state.current.duration_seconds, 70);
  assert.equal(f.context.playbackPosition(), 30); assert.equal(f.statuses.at(-1), 'Пауза');
  f.context.togglePlay(); audio.emit('loadedmetadata'); assert.equal(audio.currentTime, 30); assert.equal(audio.plays, 1);
  f.state.resume = { track_id: 'b', position: 5 }; f.context.restoreListening(); assert.equal(f.state.current.id, 'c');
});

test('sleep timer stops after the song or at its time and leaves the next start untouched', () => {
  const f = fixture(), timers = []; let now = 1000;
  Object.assign(f.context, { setTimeout: (_fn, delay) => timers.push(delay), clearTimeout() {}, Date: class extends Date { static now() { return now; } } });
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.context.startSleep(null);
  f.state.audio.finish(); assert.equal(f.state.current.id, 'a'); assert.equal(f.state.sleep, null);
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.context.startSleep(15); assert.deepEqual(timers, [900050]);
  f.context.checkSleep(); assert.equal(f.state.audio.paused, false);
  now += 900000; f.state.audio.emit('timeupdate'); assert.equal(f.state.audio.paused, true); assert.equal(f.state.sleep, null); assert.equal(f.state.allowAutoAdvance, false);
  f.context.playTrack(f.tracks[0]); f.state.audio.emit('playing'); f.state.audio.finish(); assert.notEqual(f.state.current.id, 'a');
});
