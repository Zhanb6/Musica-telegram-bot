import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('function renderProgress('), source.indexOf('\nfunction measurePlayer('));
const clock = source.slice(source.indexOf('function clock('), source.indexOf('\nfunction listeningTime('));

test('mini clock and thin progress use local media position, seek target and unknown duration correctly', () => {
  const nodes = new Map(); const $ = id => { if (!nodes.has(id)) nodes.set(id, { style: {}, setAttribute() {} }); return nodes.get(id); };
  const state = { audio: { duration: 198, currentTime: 42 }, current: {}, seeking: false, seekTarget: null };
  const context = vm.createContext({ state, $, renderFullProgress() {}, playbackPosition: () => state.audio.currentTime });
  vm.runInContext(clock + consumer, context); context.renderProgress();
  assert.equal($('mini-time').textContent, '0:42 / 3:18'); assert.ok(Math.abs(parseFloat($('mini-progress-fill').style.width) - 21.2121) < .01);
  state.seeking = true; state.seekTarget = 100; context.renderProgress(); assert.equal($('mini-time').textContent, '1:40 / 3:18');
  state.seeking = false; state.audio = { duration: NaN, currentTime: 0, paused: true }; context.renderProgress();
  assert.equal($('mini-time').textContent, '0:00 / —:—'); assert.equal($('mini-progress-fill').style.width, '0%');
  state.audio = { duration: 60, currentTime: 60, ended: true }; context.renderProgress();
  assert.equal($('mini-time').textContent, '1:00 / 1:00'); assert.equal($('mini-progress-fill').style.width, '100%');
});
