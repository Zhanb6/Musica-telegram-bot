import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const rowSource = source.slice(source.indexOf('function trackRow('), source.indexOf('\nfunction renderLibrary('));
class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.listeners = {}; }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...nodes) { this.children.push(...nodes); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }
  fire(type, args = {}) { this.listeners[type]?.({ detail: 1, ...args }); }
}
function setup({ current = null, audio = null, supported = true, preserveOrder = false } = {}) {
  const track = { id: 'one', title: 'Whole song title', artist: 'Topic artist', performer: 'Artist and guest', supported };
  const other = { id: 'two' };
  const queue = [track, other];
  const state = { current, audio, filtered: queue, musicIntent: 0 };
  const calls = [];
  let selection = null;
  const context = vm.createContext({
    state, track, queue, preserveOrder,
    document: { createElement: tag => new Node(tag) },
    window: { getSelection: () => selection },
    textElement: (tag, className, text) => Object.assign(new Node(tag), { className, textContent: text }),
    decorateTrackArt() {}, icon: name => Object.assign(new Node('svg'), { name }),
    togglePlay: () => calls.push(['resume']),
    setContext: (ids, shuffle, id) => calls.push(['context', Array.from(ids), shuffle, id]),
    playTrack: t => calls.push(['play', t.id]),
    openTrackActions: (t, playlist, tracks) => calls.push(['more', t.id, playlist, tracks]),
  });
  const intent = source.slice(source.indexOf('function noteMusicSelection('), source.indexOf('\nfunction trackRow('));
  vm.runInContext(intent + 'var makeRow = ' + rowSource + ';', context);
  const row = context.makeRow(track, queue, 'playlist', preserveOrder);
  return { state, row, play: row.children[0], more: row.children[1], calls, queue, select: value => { selection = value; } };
}
test('one song button contains cover and all text, adjacent menu stays independent', () => {
  const { row, play, more, calls, queue } = setup();
  assert.deepEqual(row.children.map(n => n.tag), ['button', 'button']);
  assert.equal(play.children[0].tag, 'span');
  assert.equal(play.children[1].children[0].textContent, 'Whole song title');
  assert.equal(play.children[1].children[1].textContent, 'Artist and guest');
  assert.equal(play.children[1].children[0].tag, 'span');
  more.fire('click');
  assert.deepEqual(calls, [['more', 'one', 'playlist', queue]]);
  play.fire('click');
  assert.deepEqual(calls.slice(1), [['context', ['one', 'two'], true, 'one'], ['play', 'one']]);
});
test('playlist row preserves ordering when requested', () => {
  const { play, calls } = setup({ preserveOrder: true });
  play.fire('click');
  assert.deepEqual(calls[0], ['context', ['one', 'two'], false, 'one']);
});
test('current playing row keeps playing, paused row resumes without resetting context', () => {
  const active = setup({ current: { id: 'one' }, audio: { paused: false } });
  active.play.fire('click');
  assert.deepEqual(active.calls, []);
  assert.equal(active.state.musicIntent, 1); // Keeping the current song is still a new explicit selection.
  assert.equal(active.play.attrs['aria-pressed'], 'true');
  const paused = setup({ current: { id: 'one' }, audio: { paused: true } });
  paused.play.fire('click');
  assert.deepEqual(paused.calls, [['resume']]);
});
test('pointer drag and cancellation suppress accidental click, next tap and keyboard still work', () => {
  const { play, calls } = setup();
  play.fire('pointerdown', { pointerId: 1, clientX: 10, clientY: 10 });
  play.fire('pointermove', { pointerId: 1, clientX: 10, clientY: 50 });
  play.fire('click');
  assert.deepEqual(calls, []);
  play.fire('pointerdown', { pointerId: 2, clientX: 10, clientY: 10 });
  play.fire('pointercancel'); play.fire('click');
  assert.deepEqual(calls, []);
  play.fire('pointerdown', { pointerId: 3, clientX: 10, clientY: 10 });
  play.fire('click');
  assert.equal(calls.length, 2);
  play.fire('pointerdown', { pointerId: 4, clientX: 10, clientY: 10 });
  play.fire('pointercancel'); play.fire('click', { detail: 0 });
  assert.equal(calls.length, 4);
});
test('selected row text does not start playback; unsupported song disabled but menu available', () => {
  const { play, calls, select } = setup();
  select({ toString: () => 'selected title', anchorNode: play.children[1] });
  play.fire('click'); assert.deepEqual(calls, []);
  const unavailable = setup({ supported: false });
  assert.equal(unavailable.play.disabled, true);
  unavailable.more.fire('click'); assert.equal(unavailable.calls[0][0], 'more');
});
test('playback projection keeps row contents intact and updates accessible state', () => {
  const { row, play } = setup();
  const content = play.children;
  row.classList = { toggle() {} }; row.querySelector = () => play;
  const transport = new Node('button'); transport.replaceChildren = () => {};
  const state = { current: { id: 'one' }, audio: { paused: false, ended: false }, tracks: [{ id: 'one', title: 'Title', artist: 'Artist' }] };
  const context = vm.createContext({ state, $: () => transport, document: { querySelectorAll: () => [row] }, icon() {}, updateTrackDetails() {}, renderCollectionPlayback() {}, renderContinue() {}, renderTrackFailure() {}, syncSystemMedia() {} });
  const projection = source.slice(source.indexOf('function renderPlaybackState('), source.indexOf('\nfunction renderProgress('));
  vm.runInContext(projection + '\nrenderPlaybackState();', context);
  assert.equal(play.children, content);
  assert.equal(play.attrs['aria-pressed'], 'true');
  assert.equal(play.attrs['aria-label'], 'Играет: Title — Artist');
});

for (const fromPlaylist of [false, true]) for (const otherPlaying of [false, true]) {
  test(`repeated player menu keeps ${fromPlaylist ? 'playlist' : 'filtered'} context with ${otherPlaying ? 'another current track' : 'no audio'}`, () => {
    const preview = { id: 'selected', title: 'Selected', artist: 'Artist' };
    const next = { id: 'next', title: 'Next', artist: 'Artist' };
    const missing = { id: 'removed', title: 'Removed', artist: 'Artist' };
    const initial = fromPlaylist ? [next, missing, preview] : [preview, missing, next];
    const expected = initial.filter(t => t !== missing).map(t => t.id);
    const current = otherPlaying ? { id: 'current' } : null;
    const audio = otherPlaying ? { paused: false } : null;
    const state = { tracks: [preview, next], filtered: [preview], current, audio, favorites: new Set(), preferences: { queue: ['pending'], context: ['current'] } };
    const elements = new Map();
    const element = id => {
      if (!elements.has(id)) elements.set(id, { open: false, listeners: {}, append() {}, replaceChildren() {}, close() { this.open = false; }, showModal() { this.open = true; }, focus() {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
      return elements.get(id);
    };
    let operations = [];
    const played = [];
    const context = vm.createContext({
      state, preview, initial, $: element, telegram: null, noteMusicSelection() {},
      openActions: () => { operations = []; return { append() {} }; },
      textElement: () => ({ append() {}, setAttribute() {} }), updateTrackDetails() {}, decorateTrackArt() {},
      openSheet: dialog => dialog.showModal(), closeSheet: dialog => dialog.close(),
      actionButton: (label, fn) => { operations.push({ label, fn }); return {}; },
      setContext: ids => { state.preferences.context = Array.from(ids); },
      playTrack: track => played.push(track.id),
    });
    const actions = source.slice(source.indexOf('function openTrackActions('), source.indexOf('\nfunction choosePlaylist('));
    const player = source.slice(source.indexOf('function openFullPlayer('), source.indexOf('\nfunction updateTrackDetails('));
    const actionsStart = source.indexOf("$('current-actions').addEventListener");
    const actionsListener = source.slice(actionsStart, source.indexOf('\n', actionsStart));
    const playStart = source.indexOf("$('full-play').addEventListener");
    const playListener = source.slice(playStart, source.indexOf("\n$('full-previous')", playStart));
    vm.runInContext(actions + player + actionsListener + playListener + '\nopenTrackActions(preview, null, initial);', context);
    operations.find(operation => operation.label === 'Открыть плеер').fn();
    for (let cycle = 0; cycle < 2; cycle++) {
      element('current-actions').listeners.click();
      operations.find(operation => operation.label === 'Открыть плеер').fn();
      assert.deepEqual(Array.from(state.previewContext), expected);
      assert.equal(state.current, current);
      assert.equal(state.audio, audio);
      assert.deepEqual(state.preferences.queue, ['pending']);
    }
    element('full-play').listeners.click();
    assert.deepEqual(state.preferences.context, expected);
    assert.deepEqual(state.preferences.queue, ['pending']);
    assert.deepEqual(played, ['selected']);
  });
}
