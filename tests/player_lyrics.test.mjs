import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { activeLyric } from '../player/static/lyrics.mjs';

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const section = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));

class Node {
  constructor(text = '') { this.textContent = text; this.children = []; this.names = new Set(); this.attributes = {}; this.scrolls = []; this.offsetTop = 0; this.offsetHeight = 20; this.clientHeight = 200; this.hidden = false;
    this.classList = { add: name => this.names.add(name), remove: name => this.names.delete(name), toggle: (name, on) => (on ? this.names.add(name) : this.names.delete(name)) }; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, fn) { this[name] = fn; }
  replaceChildren(...nodes) { this.children = nodes; }
  prepend(...nodes) { this.children.unshift(...nodes); }
  append(...nodes) { this.children.push(...nodes); }
  scrollTo(options) { this.scrolls.push(options); }
}

function fixture(responses) {
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  const requests = []; const player = { position: 0, isCurrent: true };
  const state = { preview: { id: 'a' }, seeking: false, seekTarget: null, lyricsOpen: true, lyricsCache: new Map(), lyricsShown: null, lyricsLine: -1, lyricsTouched: 0 };
  const context = vm.createContext({ state, $, activeLyric, textElement: (_tag, name, text) => { const node = new Node(text); if (name) node.names.add(name); return node; },
    request: async path => { requests.push(path); const value = await responses[path.at(-1)].shift(); if (value instanceof Error) throw value; return value; } });
  vm.runInContext(section('function renderLyrics(', '\nfunction resumeBackgroundPlayback('), context);
  context.renderFullProgress = () => context.highlightLyric(player);
  const active = () => $('lyrics-panel').children.filter(node => node.names.has('lyric-active')).map(node => node.textContent);
  return { state, context, $, requests, player, active, settle: () => new Promise(resolve => setImmediate(resolve)) };
}
const song = { synced: true, lines: [{ time: 1, text: 'one' }, { time: 3, text: '' }, { time: 5, text: 'two' }] };

test('active line is found before, between and after the lines', () => {
  assert.deepEqual([0, 1, 2.9, 3, 99].map(time => activeLyric(song.lines, time)), [-1, 0, 0, 1, 2]); assert.equal(activeLyric([], 5), -1);
});

test('lyrics load once, follow playback and seeking, and do not pull the listener back while scrolling', async () => {
  const f = fixture({ a: [song] }); f.context.renderLyrics(); assert.equal(f.$('lyrics-panel').children[0].textContent, 'Ищем текст…'); assert.equal(f.$('full-player-art').hidden, true);
  await f.settle(); assert.deepEqual(f.active(), []); f.player.position = 1.2; f.context.renderFullProgress(); assert.deepEqual(f.active(), ['one']); assert.equal(f.$('lyrics-panel').scrolls.length, 1);
  f.context.renderFullProgress(); assert.equal(f.$('lyrics-panel').scrolls.length, 1);
  f.state.lyricsTouched = Date.now(); f.player.position = 6; f.context.renderFullProgress(); assert.deepEqual(f.active(), ['two']); assert.equal(f.$('lyrics-panel').scrolls.length, 1);
  f.state.seeking = true; f.state.seekTarget = 3.5; f.context.renderFullProgress(); assert.deepEqual(f.active(), ['♪']); f.state.seeking = false;
  f.player.isCurrent = false; f.context.renderFullProgress(); assert.deepEqual(f.active(), []);
  f.state.lyricsOpen = false; f.context.renderLyrics(); assert.equal(f.$('lyrics-panel').hidden, true); assert.equal(f.$('full-player-art').hidden, false);
  f.state.lyricsOpen = true; f.state.lyricsShown = null; f.context.renderLyrics(); assert.deepEqual(f.requests, ['/api/lyrics/a']);
});

test('a late answer for the previous song is not shown, failures can be retried and missing text is explained', async () => {
  let release; const f = fixture({ a: [new Promise(resolve => { release = resolve; })], b: [new Error('offline'), { synced: false, lines: [] }], c: [{ synced: false, lines: [{ time: null, text: 'plain' }] }] });
  f.context.renderLyrics(); f.state.preview = { id: 'b' }; f.context.renderLyrics(); release(song); await f.settle();
  const panel = f.$('lyrics-panel'); assert.equal(panel.children[0].textContent, 'offline'); panel.children[1].click(); await f.settle();
  assert.equal(panel.children[0].textContent, 'Текст этой песни не найден.');
  f.state.preview = { id: 'c' }; f.context.renderLyrics(); await f.settle(); f.player.position = 9; f.context.renderFullProgress();
  assert.deepEqual(panel.children.map(node => node.textContent), ['Для этой записи нет точного времени строк.', 'plain']); assert.deepEqual(f.active(), []);
});

test('an answer that arrives after switching users is dropped', async () => {
  let release; const f = fixture({ a: [new Promise(resolve => { release = resolve; })] }); f.context.renderLyrics();
  f.state.lyricsCache = new Map(); release(song); await f.settle(); assert.equal(f.state.lyricsCache.size, 0);
});
