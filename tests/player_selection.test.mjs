import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { validatePreferences, nextPlayback } from '../player/static/preferences.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

function fixture(extra = {}) {
  const nodes = new Map(), notices = [], requests = [];
  const $ = id => { if (!nodes.has(id)) nodes.set(id, { hidden: false, setAttribute(name, value) { this[name] = value; }, querySelectorAll: () => [] }); return nodes.get(id); };
  const tracks = ['a', 'b', 'c', 'd'].map(id => ({ id, title: id }));
  const state = { userId: '1', sessionGeneration: 1, tracks, libraryRows: tracks, favorites: new Set(), playlists: [{ id: 'p', name: 'P', track_ids: ['a', 'gone', 'b', 'c'] }], current: null, audio: null,
    preferences: { queue: [], context: ['a', 'b', 'c', 'd'], contextTrack: 'a', shuffle: false, repeat: 'off', sort: 'recent' }, ...extra };
  const context = vm.createContext({ state, $, validatePreferences, document: { body: { classList: { add() {}, remove() {} } } }, plural: (_n, forms) => forms[2], notice: text => notices.push(text),
    syncBackButton() {}, noteMusicSelection() {}, savePreferences() {}, closeSheet() {}, refreshQueueView() {}, renderPlaybackState() {}, renderLibrary() {}, renderPlaylists() {}, renderDiscover() {}, renderHistory() {}, renderMix() {}, retireAudio() {}, measurePlayer() {},
    setManualQueue: ids => { state.preferences.queue = ids; }, request: async (path, body) => { requests.push([path, body]); return context.reply(path, body); },
    stepTrack() { const next = nextPlayback(validatePreferences(state.preferences, state.tracks), state.current.id, { direction: 1 }); state.current = state.tracks.find(track => track.id === next.id) || state.current; } });
  vm.runInContext(section('function addedThisWeek(', '\nfunction renderCollectionHeader(') + section('async function movePlaylistTrack(', '\nfunction playlistNameForm(') + section('async function deleteTracks(', '\nfunction searchStorage('), context);
  return { state, context, $, notices, requests };
}

test('selection keeps the tap order, selects all visible songs and ends after an action', () => {
  const { state, context, $ } = fixture();
  context.startSelection(); assert.equal($('selection-delete').disabled, true);
  context.toggleSelected('c'); context.toggleSelected('a'); context.toggleSelected('b'); context.toggleSelected('b');
  assert.deepEqual([...context.selectedTracks()].map(track => track.id), ['c', 'a']); assert.equal($('selection-delete').disabled, false);
  context.queueSelected(); assert.deepEqual([...state.preferences.queue], ['c', 'a']); assert.equal(state.selection, null); assert.equal($('selection-bar').hidden, true);
  context.startSelection(); context.toggleAllSelected(); assert.equal(state.selection.size, 4); assert.equal($('selection-all').textContent, 'Снять все');
  context.toggleAllSelected(); assert.equal(state.selection.size, 0);
});

test('the week filter needs a known recent date', () => {
  const { context } = fixture(), at = days => new Date(Date.now() - days * 86400000).toISOString();
  assert.equal(context.addedThisWeek({ added_at: at(6) }), true); assert.equal(context.addedThisWeek({ added_at: at(8) }), false); assert.equal(context.addedThisWeek({ added_at: null }), false);
});

test('playlist order moves around unavailable songs and returns after a failed save', async () => {
  const { state, context, requests, notices } = fixture(); const order = () => [...state.playlists[0].track_ids].join(' ');
  context.reply = (_path, body) => ({ playlist: { id: 'p', name: 'P', ...body } });
  await context.movePlaylistTrack('p', 'a', 'b', true); assert.equal(order(), 'gone b a c');
  await context.movePlaylistTrack('p', 'c', 'b', false); assert.equal(order(), 'gone c b a'); assert.equal(requests.length, 2);
  context.reply = () => { throw new Error('offline'); };
  await context.movePlaylistTrack('p', 'a', 'c', false); assert.equal(order(), 'gone c b a'); assert.match(notices[0], /offline/); assert.equal(state.playlistSaving, false);
});

test('deleting the playing song and the next ones continues with the first song that stays', async () => {
  const tracks = ['a', 'b', 'c', 'd'].map(id => ({ id, title: id }));
  const { state, context, requests, notices } = fixture({ current: tracks[0], audio: { paused: false, pause() {} } });
  context.reply = () => ({ deleted: ['a', 'b', 'c'], chat_messages: 3 });
  await context.deleteTracks(tracks.slice(0, 3), true);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0][1])), { track_ids: ['a', 'b', 'c'], from_chat: true });
  assert.equal(state.current.id, 'd'); assert.deepEqual(state.tracks.map(track => track.id), ['d']); assert.deepEqual([...state.playlists[0].track_ids], ['gone']); assert.equal(notices.length, 1);
});
