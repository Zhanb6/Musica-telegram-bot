import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { bindQueueSwipe } from '../player/static/queue_swipe.mjs';
import { validatePreferences, shuffledQueue } from '../player/static/preferences.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

function swipe(points, { blocked = false, cancel = false, allowed = true } = {}) {
  const handlers = {}, classes = new Set(), removed = [];
  const row = { isConnected: true, style: { setProperty(_name, value) { this.transform = value; }, removeProperty() { delete this.transform; } }, getBoundingClientRect: () => ({ width: 340 }),
    classList: { add: name => classes.add(name), remove: (...names) => names.forEach(name => classes.delete(name)), toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } };
  const target = { closest: selector => selector === '.queue-song' ? row : blocked ? {} : null };
  bindQueueSwipe({ addEventListener: (name, fn) => { handlers[name] = fn; } }, { canSwipe: () => allowed, onRemove: item => removed.push(item) });
  const event = ([x, y]) => ({ target, pointerId: 1, button: 0, clientX: x, clientY: y });
  handlers.pointerdown(event(points[0])); for (const point of points.slice(1)) handlers.pointermove(event(point));
  if (cancel) handlers.pointercancel(); else handlers.pointerup(event(points.at(-1)));
  const click = { detail: 1, preventDefault() { this.stopped = true; }, stopImmediatePropagation() {} }; handlers.click(click);
  assert.equal(classes.size, 0); assert.equal(row.style.transform, undefined);
  return { removed: removed.length, click: Boolean(click.stopped) };
}

test('only a long left swipe removes a queue row and it never counts as a tap', () => {
  assert.deepEqual(swipe([[300, 50], [280, 52], [160, 55]]), { removed: 1, click: true });
  assert.deepEqual(swipe([[300, 50], [280, 52], [250, 55]]), { removed: 0, click: true });
  assert.deepEqual(swipe([[300, 50]]), { removed: 0, click: false });
  assert.deepEqual(swipe([[300, 50], [296, 80], [100, 80]]), { removed: 0, click: false });
  assert.deepEqual(swipe([[100, 50], [300, 50]]), { removed: 0, click: false });
  assert.equal(swipe([[300, 50], [160, 50]], { cancel: true }).removed, 0);
  assert.equal(swipe([[300, 50], [160, 50]], { blocked: true }).removed, 0);
  assert.equal(swipe([[300, 50], [160, 50]], { allowed: false }).removed, 0);
});

function preferences(extra = {}) {
  const tracks = ['a', 'b', 'c', 'd'].map(id => ({ id, compilation: id === 'c' }));
  const state = { userId: '1', sessionGeneration: 1, queueRevision: 0, tracks, playlists: [], current: { id: 'a' }, preferences: { queue: ['d'], context: ['a', 'b', 'c', 'd'], contextTrack: 'a', shuffle: false, repeat: 'off', sort: 'recent' }, ...extra };
  const context = vm.createContext({ state, validatePreferences, PREFERENCE_LIMIT: 2000, shuffledQueue, notice() {}, savePreferences() {}, renderPreferences() {}, refreshQueueView() { state.queueRevision++; }, localStorage: { getItem() { return null; }, setItem() {} } });
  vm.runInContext(section('function restoreUpcoming(', '\nfunction preferenceKey(') + section('function setContext(', '\nfunction renderPreferences('), context);
  return { state, context };
}

test('a removed upcoming song can be returned once', () => {
  const { state, context } = preferences();
  context.removeUpcoming({ id: 'b', index: null }, 1); assert.deepEqual([...state.preferences.context], ['a', 'c', 'd']);
  context.restoreUpcoming(state.queueUndo); assert.deepEqual([...state.preferences.context], ['a', 'b', 'c', 'd']);
  context.removeUpcoming({ id: 'd', index: 0 }, 0); assert.deepEqual([...state.preferences.queue], []); assert.equal(state.preferences.context.length, 4);
});

test('shuffle skips compilations except a chosen one or a playlist that has them', () => {
  const shuffled = (current, playlists = []) => { const { state, context } = preferences({ playlists }); state.preferences.shuffle = true; context.setContext(['a', 'b', 'c', 'd'], true, current); return [...state.preferences.context].sort().join(''); };
  assert.equal(shuffled('a'), 'abd'); assert.equal(shuffled('c'), 'abcd');
  assert.equal(shuffled('a', [{ track_ids: ['a', 'b', 'c', 'd'] }]), 'abcd');
  const { state, context } = preferences(); context.setContext(['a', 'c'], true, 'a'); assert.deepEqual([...state.preferences.context], ['a', 'c']);
});
