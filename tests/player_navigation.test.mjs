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
    const event = { target, touches: name === 'touchend' || name === 'touchcancel' ? [] : [point], changedTouches: [point], cancelable: true, preventDefault() { this.prevented = true; }, ...extra };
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

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const navigation = source.slice(source.indexOf('function switchTab('), source.indexOf('\nfunction updateTelegramInsets('));
const back = source.slice(source.indexOf('function leaveHiddenLibrary('), source.indexOf("$('back-to-artists').addEventListener"));
function appContext(state, top = null) {
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, { replaceChildren() {}, setAttribute() {} }); return nodes.get(id); };
  const scrolls = [];
  const context = vm.createContext({ state, $, telegram: null, compactSearchRestore: null,
    topSheet: () => top, closeSheet: () => { top = null; }, pageScrollPosition: () => ({ x: 0, y: 400 }), scrollPageTo: position => scrolls.push(position.top),
    document: { querySelectorAll: () => [], createDocumentFragment: () => ({ append() {} }) }, textElement() {}, renderLibrary() {}, renderPlaylists() {}, renderDiscover() {}, loadStats() {},
  });
  vm.runInContext(navigation + back, context);
  return { context, nodes, $, scrolls };
}

test('shared back closes top dialog then nested parent, and stops at sibling roots', () => {
  const audio = { paused: false }, preferences = { queue: ['pending'] };
  const state = { tab: 'artists', selectedArtist: 'Artist', selectedPlaylist: 'list', artistListScrollY: 200, playlistListScrollY: 100, onlyHidden: false, audio, preferences };
  const { context, scrolls } = appContext(state, { open: true });
  context.goBack(); assert.equal(state.selectedArtist, 'Artist');
  context.goBack(); assert.equal(state.selectedArtist, null); assert.equal(scrolls.at(-1), 200); assert.equal(context.canGoBack(), false);
  state.tab = 'playlists'; context.goBack(); assert.equal(state.selectedPlaylist, null); assert.equal(scrolls.at(-1), 100);
  context.goBack(); assert.equal(state.tab, 'playlists'); assert.equal(context.canGoBack(), false);
  assert.equal(state.audio, audio); assert.equal(state.preferences, preferences);
});

test('100 sibling tab switches create no Back chain, including previously selected details', () => {
  const state = { tab: 'artists', selectedArtist: 'Artist', selectedPlaylist: 'list', onlyHidden: false };
  const { context } = appContext(state);
  for (let index = 0; index < 100; index++) {
    const tab = ['library', 'artists', 'discover', 'playlists', 'stats'][index % 5];
    context.switchTab(tab, { root: true });
    assert.equal(context.canGoBack(), false);
    context.goBack(); assert.equal(state.tab, tab);
  }
  assert.equal(state.selectedArtist, null); assert.equal(state.selectedPlaylist, null);
});

test('Hidden is a child collection whose Back restores ordinary filters without touching music', () => {
  const audio = { paused: false }, preferences = { queue: ['pending'] };
  const state = { tab: 'library', onlyHidden: true, selectedArtist: null, selectedPlaylist: null, hiddenReturnFilters: { search: 'Saved query', artist: 'Artist', favorites: true, week: true }, audio, preferences };
  const { context, $, scrolls } = appContext(state);
  context.setWeekFilter = enabled => { state.onlyWeek = enabled; };
  assert.equal(context.canGoBack(), true); context.goBack(); assert.equal(state.onlyWeek, true);
  assert.equal(state.onlyHidden, false); assert.equal($('search').value, 'Saved query'); assert.equal($('artist-filter').value, 'Artist');
  assert.equal(state.onlyFavorites, true); assert.equal(context.canGoBack(), false); assert.equal(scrolls.at(-1), 0);
  assert.equal(state.audio, audio); assert.equal(state.preferences, preferences);
});

test('a missing playlist selection is cleared and cannot leave a phantom Back button', () => {
  const state = { tab: 'playlists', playlists: [], tracks: [], favorites: new Set(), selectedPlaylist: 'missing', selectedArtist: null, onlyHidden: false };
  const { context, $ } = appContext(state);
  const playlists = source.slice(source.indexOf('function favoriteIds('), source.indexOf('\nfunction openQueue('));
  vm.runInContext(playlists, context); context.renderPlaylists();
  assert.equal(state.selectedPlaylist, null); assert.equal($('playlist-content').hidden, true); assert.equal($('page-back').hidden, true); assert.equal(context.canGoBack(), false);
});

test('Statistics opens from History and Back returns through History to the library', () => {
  const state = { tab: 'library', libraryChild: null, selectedArtist: null, selectedPlaylist: null, onlyHidden: false, history: { items: [], loaded: true }, mix: { ids: [] } };
  const { context, $ } = appContext(state);
  let loads = 0; context.loadStats = () => loads++; context.renderHistory = () => {};
  vm.runInContext(source.slice(source.indexOf('function openLibraryChild('), source.indexOf('\nfunction historyDate(')), context);
  const visible = () => ['library', 'history', 'stats'].filter(name => !$(`${name}-view`).hidden);
  context.openLibraryChild('history'); context.openLibraryChild('stats');
  assert.deepEqual(visible(), ['stats']); assert.equal(loads, 1); assert.equal(context.canGoBack(), true);
  context.goBack(); assert.deepEqual(visible(), ['history']);
  context.goBack(); assert.deepEqual(visible(), ['library']); assert.equal(context.canGoBack(), false);
});

test('My mix and the forgotten songs load separately, and the forgotten list is rebuilt on every opening', async () => {
  const state = { tab: 'library', userId: '1', sessionGeneration: 1, libraryChild: null, selectedArtist: null, selectedPlaylist: null, onlyHidden: false, tracks: [{ id: 'a' }, { id: 'b' }] };
  const { context, $ } = appContext(state), paths = [], answers = [], stored = new Map();
  Object.assign(context, { searchStorage: () => ({ getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) }), trackRow: track => track, plural: (_n, forms) => forms[0],
    request: path => { paths.push(path); return new Promise(resolve => answers.push(ids => resolve({ track_ids: ids }))); } });
  $('mix-list').replaceChildren = function (...rows) { this.rows = rows.map(track => track.id).join(''); };
  vm.runInContext(source.slice(source.indexOf('function openLibraryChild('), source.indexOf('\nfunction historyDate(')) + source.slice(source.indexOf('function newMix('), source.indexOf('\nfunction cancelRecognition(')), context);
  state.mix = context.newMix(); const settle = () => new Promise(resolve => setImmediate(resolve));
  context.openMix('mix'); context.openMix('forgotten'); answers[1](['b']); answers[0](['a']); await settle();
  assert.equal($('mix-list').rows, 'b'); assert.equal($('mix-title').textContent, 'Давно не слушал'); assert.equal($('mix-view').hidden, false);
  assert.doesNotMatch(paths[0], /kind=/); assert.match(paths[1], /kind=forgotten/); assert.equal(stored.size, 2);
  context.openMix('forgotten'); assert.equal(paths.length, 3); assert.equal(paths[2], paths[1]); answers[2]([]); await settle();
  assert.equal($('mix-play').disabled, true); assert.equal($('mix-status').textContent, 'Таких песен сейчас нет.');
  context.openMix('mix'); answers[3](['a']); await settle(); context.openMix('mix'); assert.equal(paths.length, 4); assert.equal($('mix-title').textContent, 'Мой микс');
});

test('tape reels exchange area with playback time and stay within bounds', () => {
  const nodes = Object.fromEntries(['full-seek', 'reel-left', 'reel-right'].map(id => [id, { setAttribute(_name, value) { this.r = Number(value); } }]));
  const context = vm.createContext({ $: id => nodes[id] });
  vm.runInContext(source.slice(source.indexOf('function renderReels('), source.indexOf('\nfunction renderFullProgress(')), context);
  const at = (value, max) => { Object.assign(nodes['full-seek'], { value, max }); context.renderReels(); return [nodes['reel-left'].r, nodes['reel-right'].r]; };
  assert.deepEqual(at('0', '200'), [15, 8]); assert.deepEqual(at('200', '200'), [8, 15]); assert.deepEqual(at('0', '0'), [15, 8]);
  const [left, right] = at('100', '200'); assert.equal(left, right);
});

test('repeated starts of one song in a row share a history line within a day', () => {
  const context = vm.createContext({ historyDate: value => value.slice(0, 10) });
  vm.runInContext(source.slice(source.indexOf('function mergedHistory('), source.indexOf('\nfunction renderHistory(')), context);
  const item = (track_id, started_at, seconds) => ({ track_id, started_at, seconds });
  const items = [item('a', '2026-12-29T15:13', 0), item('a', '2026-12-29T15:12', 10), item('b', '2026-12-29T15:00', 5), item('a', '2026-12-29T14:00', 7), item('a', '2026-12-28T23:59', 3)];
  assert.deepEqual(Array.from(context.mergedHistory(items), row => [row.track_id, row.started_at, row.seconds]), [['a', '2026-12-29T15:13', 10], ['b', '2026-12-29T15:00', 5], ['a', '2026-12-29T14:00', 7], ['a', '2026-12-28T23:59', 3]]);
  assert.equal(items[0].seconds, 0);
});

test('artist in the full player opens the artist page without old filters; Back leads to the artist list', () => {
  const state = { tab: 'library', libraryChild: 'history', selectedArtist: null, selectedPlaylist: null, onlyHidden: false, onlyFavorites: true };
  const { context, $ } = appContext(state, {}); $('search').value = 'old'; $('artist-filter').value = 'Other';
  context.openArtist('Artist');
  assert.deepEqual([state.tab, state.selectedArtist, state.libraryChild, state.onlyFavorites], ['artists', 'Artist', null, false]);
  assert.equal($('search').value + $('artist-filter').value, ''); assert.equal($('library-view').hidden, false);
  context.goBack(); assert.deepEqual([state.tab, state.selectedArtist], ['artists', null]);
});
