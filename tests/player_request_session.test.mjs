import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('function authFailed('), source.indexOf('\nconst transport ='));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function setup(fetch) {
  const audio = { paused: false, pauses: 0, pause() { this.paused = true; this.pauses++; } };
  const state = { userId: '111', csrf: 'csrfA', sessionGeneration: 1, audio };
  const nodes = new Map([['app', { hidden: false }], ['gate', { hidden: true }]]);
  const $ = id => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); };
  let closes = 0;
  const context = vm.createContext({ state, $, fetch, telegram: { initData: 'fake' }, closeSheet() { closes++; }, measurePlayer() {}, syncSystemMedia() {}, cancelRecognition() {}, recordResume() {} });
  vm.runInContext(consumer, context);
  return { context, state, audio, $, closes: () => closes };
}
const response = status => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => ({ error: { code: 'expired', message: 'Expired request' }, value: 'response body' }) });

for (const change of ['owner', 'same-owner-session', 'generation', 'csrf', 'current']) for (const status of [200, 401]) {
  test(`${change} ${status} response preserves newer session and only current 401 invalidates`, async () => {
    const pending = deferred(); const { context, state, audio, $, closes } = setup(async () => pending.promise);
    const loading = context.request('/api/library');
    if (change === 'owner') { state.userId = '222'; state.sessionGeneration = 2; state.csrf = 'csrfB'; }
    if (change === 'same-owner-session') { state.sessionGeneration = 2; state.csrf = 'csrfB'; }
    if (change === 'generation') state.sessionGeneration = 2;
    if (change === 'csrf') state.csrf = 'csrfB';
    const generation = state.sessionGeneration, csrf = state.csrf;
    pending.resolve(response(status));
    if (status === 401) await assert.rejects(loading, error => error.status === 401 && error.code === 'expired');
    else assert.equal((await loading).value, 'response body');
    if (change === 'current' && status === 401) {
      assert.equal(state.csrf, null); assert.equal(state.sessionGeneration, generation + 1); assert.equal(audio.pauses, 1);
      assert.equal($('app').hidden, true); assert.equal($('gate').hidden, false); assert.equal(closes(), 2);
    } else {
      assert.equal(state.csrf, csrf); assert.equal(state.sessionGeneration, generation); assert.equal(audio.pauses, 0);
      assert.equal($('app').hidden, false); assert.equal($('gate').hidden, true); assert.equal(closes(), 0);
    }
  });
}

test('session changed during response JSON parsing still fences old 401 global effects', async () => {
  const body = deferred(); const { context, state, audio, $ } = setup(async () => ({ ...response(401), json: () => body.promise }));
  const loading = context.request('/api/jobs/old'); await Promise.resolve();
  state.userId = '222'; state.sessionGeneration = 2; state.csrf = 'csrfB';
  body.resolve({ error: { code: 'expired', message: 'Old request' } });
  await assert.rejects(loading, error => error.status === 401);
  assert.equal(state.csrf, 'csrfB'); assert.equal(audio.pauses, 0); assert.equal($('app').hidden, false);
});

test('auth endpoint rejection remains local to guarded initialization', async () => {
  const { context, state, audio, closes } = setup(async () => response(401));
  await assert.rejects(context.request('/api/auth', { initData: 'invalid' }), error => error.status === 401);
  assert.equal(state.csrf, 'csrfA'); assert.equal(state.sessionGeneration, 1); assert.equal(audio.pauses, 0); assert.equal(closes(), 0);
});
