import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { isBackSwipe, bindBackGesture } from '../player/static/navigation.mjs';

test('back swipe requires left edge, clear right movement and horizontal dominance', () => {
  assert.equal(isBackSwipe({ startX: 20, horizontal: 80, vertical: 12 }), true);
  for (const values of [{ startX: 60, horizontal: 80, vertical: 0 }, { startX: 0, horizontal: 40, vertical: 0 }, { startX: 20, horizontal: 80, vertical: 70 }, { startX: 10, horizontal: -80, vertical: 0 }, { startX: 10, horizontal: 80, vertical: 0, cancelled: true }]) assert.equal(isBackSwipe(values), false);
});

test('touch edge gesture allows row but blocks vertical/cancel/input gestures and following ghost click', () => {
  const handlers = {};
  const surface = { addEventListener: (event, handler) => { handlers[event] = handler; } };
  let backs = 0;
  bindBackGesture(surface, { canGoBack: () => true, goBack: () => backs++ });
  const target = { closest: () => null };
  const fire = (name, x, y, extra = {}) => {
    const point = { clientX: x, clientY: y };
    const event = { target, touches: [point], changedTouches: [point], cancelable: true, preventDefault() { this.prevented = true; }, ...extra };
    handlers[name](event); return event;
  };
  fire('touchstart', 20, 200); fire('touchmove', 28, 240); fire('touchend', 100, 260);
  assert.equal(backs, 0);
  fire('touchstart', 20, 200); fire('touchcancel', 100, 200); fire('touchend', 100, 200);
  assert.equal(backs, 0);
  fire('touchstart', 20, 200, { target: { closest: () => ({}) } }); fire('touchend', 100, 200);
  assert.equal(backs, 0);
  fire('touchstart', 20, 200); assert.equal(fire('touchmove', 100, 205).prevented, true); fire('touchend', 100, 205);
  assert.equal(backs, 1);
  const click = { detail: 1, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
  handlers.click(click); assert.equal(click.prevented, true); assert.equal(click.stopped, true);
  fire('touchstart', 20, 200); // A new physical tap is never mistaken for the old gesture's click.
  const nextClick = { detail: 1 }; handlers.click(nextClick);
});

test('shared app back prioritizes top dialog, nested artist/playlist then visited root and preserves playback', async () => {
  const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
  const functions = source.slice(source.indexOf('function canGoBack('), source.indexOf("$('back-to-artists').addEventListener"));
  const audio = { paused: false };
  const preferences = { queue: ['pending'], context: ['a', 'b'] };
  const state = { tab: 'artists', selectedArtist: 'Artist', artistListScrollY: 210, selectedPlaylist: 'list', playlistListScrollY: 100, audio, preferences };
  const navigationHistory = [{ tab: 'discover', artist: null, playlist: null, x: 0, y: 50 }];
  const calls = [];
  let sheet = { name: 'top' };
  const context = vm.createContext({ state, navigationHistory, topSheet: () => sheet, closeSheet: dialog => { calls.push(['close', dialog]); sheet = null; },
    renderLibrary() {}, renderPlaylists() {}, switchTab: (tab, options) => { state.tab = tab; calls.push(['tab', tab, options.remember]); },
    requestAnimationFrame: callback => callback(), window: { scrollTo: position => calls.push(['scroll', position.top]) },
  });
  vm.runInContext(functions, context);
  context.goBack(); assert.equal(state.selectedArtist, 'Artist'); assert.equal(calls[0][0], 'close');
  context.goBack(); assert.equal(state.selectedArtist, null); assert.deepEqual(calls.at(-1), ['scroll', 210]);
  state.tab = 'playlists'; context.goBack(); assert.equal(state.selectedPlaylist, null); assert.deepEqual(calls.at(-1), ['scroll', 100]);
  context.goBack(); assert.equal(state.tab, 'discover'); assert.equal(navigationHistory.length, 0); assert.deepEqual(calls.at(-1), ['scroll', 50]);
  assert.equal(state.audio, audio); assert.equal(state.preferences, preferences); assert.equal(context.canGoBack(), false);
});

for (const kind of ['artists', 'playlists']) {
  test(`real navigation snapshots restore each ${kind} visit's own list origin`, async () => {
    const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
    const navigation = source.slice(source.indexOf('function switchTab('), source.indexOf('\nfunction updateTelegramInsets('));
    const back = source.slice(source.indexOf('function canGoBack('), source.indexOf("$('back-to-artists').addEventListener"));
    const selection = kind === 'artists' ? 'selectedArtist' : 'selectedPlaylist';
    const origin = kind === 'artists' ? 'artistListScrollY' : 'playlistListScrollY';
    const audio = { paused: false };
    const preferences = { queue: ['pending'], context: ['a', 'b'] };
    const state = { tab: kind, selectedArtist: null, selectedPlaylist: null, artistListScrollY: 0, playlistListScrollY: 0, audio, preferences, [selection]: 'A', [origin]: 200 };
    const history = [];
    const scrolls = [];
    const window = { scrollX: 12, scrollY: 100, scrollTo(position) { if (position.left !== undefined) this.scrollX = position.left; if (position.top !== undefined) this.scrollY = position.top; scrolls.push(this.scrollY); } };
    const context = vm.createContext({ state, navigationHistory: history, compactSearchRestore: null, window, telegram: null,
      document: { querySelectorAll: () => [] }, $: () => ({}), topSheet: () => null,
      renderLibrary() {}, renderPlaylists() {}, loadStats() {}, requestAnimationFrame: callback => callback(),
    });
    vm.runInContext(navigation + back, context);
    context.switchTab('library');
    // The earlier entry owns its origin even if later state changes overwrite the globals.
    state[origin] = 700; window.scrollY = 70;
    context.goBack();
    assert.equal(window.scrollY, 100);
    assert.equal(state[selection], 'A');
    context.goBack();
    assert.equal(window.scrollY, 200);
    assert.equal(state[selection], null);
    assert.equal(state[origin], 200);
    assert.equal(state.audio, audio);
    assert.equal(state.preferences, preferences);
    assert.deepEqual(preferences.queue, ['pending']);
  });
}

test('restoring an older navigation entry defaults omitted list origins safely', async () => {
  const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
  const back = source.slice(source.indexOf('function canGoBack('), source.indexOf("$('back-to-artists').addEventListener"));
  const state = { tab: 'discover', selectedArtist: null, selectedPlaylist: null, artistListScrollY: 700, playlistListScrollY: 800 };
  const context = vm.createContext({ state, navigationHistory: [{ tab: 'artists', artist: 'A', playlist: null, x: 0, y: 100 }], topSheet: () => null,
    switchTab: tab => { state.tab = tab; }, requestAnimationFrame: callback => callback(), window: { scrollTo() {} },
  });
  vm.runInContext(back, context); context.goBack();
  assert.equal(state.artistListScrollY, 0); assert.equal(state.playlistListScrollY, 0);
});

test('revisiting roots collapses cycles so Back always exhausts after tab cycling', async () => {
  const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
  const navigation = source.slice(source.indexOf('function switchTab('), source.indexOf('\nfunction updateTelegramInsets('));
  const back = source.slice(source.indexOf('function canGoBack('), source.indexOf("$('back-to-artists').addEventListener"));
  const state = { tab: 'artists', selectedArtist: null, selectedPlaylist: null, artistListScrollY: 0, playlistListScrollY: 0 };
  const history = [];
  const window = { scrollX: 0, scrollY: 0, scrollTo() {} };
  const context = vm.createContext({ state, navigationHistory: history, compactSearchRestore: null, window, telegram: null,
    document: { querySelectorAll: () => [] }, $: () => ({}), topSheet: () => null,
    renderLibrary() {}, renderPlaylists() {}, loadStats() {}, requestAnimationFrame: callback => callback(),
  });
  vm.runInContext(navigation + back, context);
  for (let repeat = 0; repeat < 25; repeat++) for (const tab of ['library', 'discover', 'artists', 'playlists', 'stats', 'library']) context.switchTab(tab);
  assert.equal(new Set(history.map(entry => entry.tab)).size, history.length);
  assert.ok(history.length <= 4);
  let clicks = 0;
  while (context.canGoBack() && clicks < 10) { context.goBack(); clicks++; }
  assert.ok(clicks <= 4); assert.equal(context.canGoBack(), false);
  const tab = state.tab; context.goBack(); assert.equal(state.tab, tab);
});
