import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackReporter, SerialTransport } from '../player/static/telemetry.mjs';

function fixture(requestOverride) {
  let now = 0;
  const calls = [];
  const transport = new SerialTransport(async (path, payload) => {
    calls.push({ path, payload: { ...payload } });
    if (requestOverride) {
      const result = await requestOverride(path, payload, calls);
      if (result !== undefined) return result;
    }
    return path.endsWith('/start') ? { playback_id: `session-${payload.track_id}`, seq: 0 } : { active: true, seq: payload.seq, credited_seconds: 0 };
  }, { sleep: async () => {} });
  const errors = [];
  const reporter = new PlaybackReporter('song-a', transport, { now: () => now, onError: error => errors.push(error) });
  return { calls, transport, reporter, errors, advance(position, ms = 1000) { now += ms; reporter.sample(position); } };
}

test('only actual playing starts a session; paused and stalled time adds no progress', async () => {
  const f = fixture();
  f.reporter.sample(10);
  f.reporter.progress();
  await f.transport.idle();
  assert.equal(f.calls.length, 0);
  f.reporter.playing(0);
  f.advance(1);
  f.advance(2);
  f.reporter.transition('pause', 2);
  f.advance(2, 30000);
  f.reporter.progress();
  f.reporter.playing(2);
  f.advance(3);
  f.reporter.transition('buffering', 3);
  f.advance(3, 20000);
  await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  assert.deepEqual(events.map(event => [event.event, event.position]), [
    ['playing', 0], ['progress', 2], ['pause', 2], ['playing', 2], ['progress', 3], ['buffering', 3],
  ]);
  assert.deepEqual(events.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
});

test('native seek flushes the last safe position and never credits the jump', async () => {
  const f = fixture();
  f.reporter.playing(0);
  f.advance(1);
  f.advance(2);
  f.reporter.transition('seek', 95);
  f.reporter.playing(95);
  f.advance(96);
  f.reporter.progress();
  await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  assert.deepEqual(events.map(event => [event.event, event.position]), [
    ['playing', 0], ['progress', 2], ['seek', 95], ['playing', 95], ['progress', 96],
  ]);
});

test('a silent position jump or suspended webview establishes a fresh baseline', async () => {
  const f = fixture();
  f.reporter.playing(0);
  f.advance(1);
  f.advance(70);
  f.advance(71);
  f.advance(101, 30000);
  f.advance(102);
  f.reporter.progress();
  await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  assert.deepEqual(events.map(event => [event.event, event.position]), [
    ['playing', 0], ['progress', 1], ['seek', 70], ['playing', 70],
    ['progress', 71], ['buffering', 101], ['playing', 101], ['progress', 102],
  ]);
});

test('global transport flushes an old track before starting a new one, even with a late start response', async () => {
  let release;
  const started = new Promise(resolve => { release = resolve; });
  const f = fixture(async (path, payload) => {
    if (path.endsWith('/start') && payload.track_id === 'song-a') await started;
  });
  f.reporter.playing(0);
  f.advance(1);
  f.reporter.close(1);
  const second = new PlaybackReporter('song-b', f.transport, { now: () => 1000 });
  second.playing(0);
  release();
  await f.transport.idle();
  assert.deepEqual(f.calls.map(call => call.path.endsWith('/start') ? `start:${call.payload.track_id}` : `${call.payload.playback_id}:${call.payload.event}:${call.payload.position}`), [
    'start:song-a', 'session-song-a:playing:0', 'session-song-a:progress:1', 'session-song-a:pause:1', 'start:song-b', 'session-song-b:playing:0',
  ]);
  f.reporter.playing(50);
  await f.transport.idle();
  assert.equal(f.calls.length, 6);
});

test('lost acknowledgements retry an identical event and preserve sequence order', async () => {
  let attempts = 0;
  const f = fixture(async (path, payload) => {
    if (path.endsWith('/event') && payload.seq === 2 && attempts++ === 0) throw new TypeError('response lost');
  });
  f.reporter.playing(0);
  f.advance(1);
  f.reporter.transition('pause', 1);
  await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  assert.deepEqual(events.map(event => event.seq), [1, 2, 2, 3]);
  assert.deepEqual(events[1], events[2]);
  assert.equal(f.errors.length, 0);
});

test('inactive playback stops reporting and calls its own handler once', async () => {
  const f = fixture(async path => path.endsWith('/event') ? { active: false } : undefined);
  let inactive = 0;
  f.reporter.onInactive = () => { inactive += 1; };
  f.reporter.playing(0);
  f.advance(1);
  f.reporter.progress();
  await f.transport.idle();
  f.reporter.playing(5);
  f.reporter.progress();
  await f.transport.idle();
  assert.equal(inactive, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/event')).length, 1);
  assert.equal(f.reporter.disabled, true);
});

test('reporter scoped transport drops queued old-owner operations before network dispatch', async () => {
  const { scopedTransport } = await import('../player/static/telemetry.mjs');
  let release; const gate = new Promise(resolve => { release = resolve; }); const requests = [];
  const transport = new SerialTransport(async (path, payload) => { requests.push([path, payload]); return { playback_id: 'new', active: true }; });
  transport.enqueue(() => gate);
  let owner = 'A'; const old = new PlaybackReporter('same-owned-id', scopedTransport(transport, () => owner === 'A'));
  old.playing(0); old.transition('pause', 1); owner = 'B';
  const current = new PlaybackReporter('same-owned-id', scopedTransport(transport, () => owner === 'B')); current.playing(0);
  release(); await transport.idle();
  assert.equal(requests.filter(([path]) => path === '/api/playback/start').length, 1);
  assert.equal(requests.filter(([path, payload]) => path === '/api/playback/event' && payload.event === 'playing').length, 1);
});

test('transport retries recheck session identity and abandonment never emits inactive/error callbacks', async () => {
  const { scopedTransport } = await import('../player/static/telemetry.mjs');
  let current = true, requests = 0;
  const transport = new SerialTransport(async () => { requests++; throw new Error('Offline'); }, { sleep: async () => { current = false; } });
  await assert.rejects(scopedTransport(transport, () => current).post('/api/playback/start', {}), error => error.code === 'stale_session');
  assert.equal(requests, 1);
  let callbacks = 0; const reporter = new PlaybackReporter('a', transport, { onInactive: () => callbacks++, onError: () => callbacks++ });
  reporter.abandon(); reporter.playing(0); reporter.fail(Object.assign(new Error(), { status: 409 }));
  assert.equal(callbacks, 0);
});
