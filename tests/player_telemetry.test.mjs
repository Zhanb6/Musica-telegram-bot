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
  return { calls, transport, reporter, errors, advance(position, ms = 1000, rate = 1) { now += ms; reporter.sample(position, rate); } };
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

const sampledServer = path => path.endsWith('/start') ? {
  playback_id: 'sampled-session', sampled_progress: true, progress_interval_seconds: 30,
} : undefined;

test('negotiated sampling sends 20 progress requests per ten minutes and no paused wakeup requests', async () => {
  const f = fixture(sampledServer);
  f.reporter.playing(0);
  await f.transport.idle();
  for (let second = 1; second <= 600; second++) { f.advance(second); await f.transport.idle(); }
  f.reporter.transition('pause', 600); await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  const progress = events.filter(event => event.event === 'progress');
  assert.equal(progress.length, 20);
  assert.equal(progress.reduce((total, event) => total + event.listened_seconds, 0), 600);
  assert.deepEqual(progress.map(event => event.sampled_seconds), Array.from({ length: 20 }, (_, index) => (index + 1) * 30));
  assert.equal(f.calls.length, 23); // start + playing + 20 progress + pause
  const pausedCount = f.calls.length;
  for (let second = 1; second <= 90; second++) f.advance(600);
  f.reporter.progress(); await f.transport.idle();
  assert.equal(f.calls.length, pausedCount);
});

test('legacy servers retain short progress cadence without new fields', async () => {
  const f = fixture(); f.reporter.playing(0); await f.transport.idle();
  for (let second = 1; second <= 30; second++) { f.advance(second); await f.transport.idle(); }
  const events = f.calls.filter(call => call.payload.event === 'progress');
  assert.equal(events.length, 6);
  assert.equal(events.some(call => 'listened_seconds' in call.payload), false);
});

test('sampled credit flushes fractional pause and excludes paused time, seeks and suspended gaps', async () => {
  const f = fixture(sampledServer); f.reporter.playing(0); await f.transport.idle();
  f.advance(2.5, 2500); f.reporter.transition('pause', 2.5);
  f.advance(2.5, 30000); f.reporter.playing(2.5);
  f.advance(4); f.reporter.transition('seek', 100); f.reporter.playing(100);
  f.advance(101); f.advance(151, 50000); f.advance(152); f.reporter.close(152);
  await f.transport.idle();
  const progress = f.calls.filter(call => call.payload.event === 'progress').map(call => call.payload);
  assert.deepEqual(progress.map(event => [event.position, event.listened_seconds, event.sampled_seconds]), [
    [2.5, 2.5, 2.5], [4, 1, 1], [101, 1, 1], [152, 1, 1],
  ]);
});

test('listening counts wall time at half and double playback speed including rate changes', async () => {
  const f = fixture(sampledServer); f.reporter.playing(0, 0.5); await f.transport.idle();
  for (let second = 1; second <= 10; second++) f.advance(second * 0.5, 1000, 0.5);
  f.advance(5, 0, 2); // ratechange samples the previous rate up to the boundary
  for (let second = 1; second <= 10; second++) f.advance(5 + second * 2, 1000, 2);
  f.reporter.transition('pause', 25); await f.transport.idle();
  const progress = f.calls.filter(call => call.payload.event === 'progress').map(call => call.payload);
  assert.equal(progress.length, 1); assert.equal(progress[0].listened_seconds, 20);
  assert.equal(progress[0].sampled_seconds, 20); assert.equal(progress[0].position, 25);
});

test('sampled progress retries identical measured payload before its terminal boundary', async () => {
  let attempts = 0;
  const f = fixture(async (path, payload) => {
    const capabilities = sampledServer(path);
    if (capabilities) return capabilities;
    if (payload.event === 'progress' && attempts++ === 0) throw new Error('lost acknowledgement');
  });
  f.reporter.playing(0); await f.transport.idle();
  f.advance(3.25, 3250); f.reporter.close(3.25); await f.transport.idle();
  const progress = f.calls.filter(call => call.payload.event === 'progress').map(call => call.payload);
  assert.equal(progress.length, 2); assert.deepEqual(progress[0], progress[1]);
  assert.equal(progress[0].listened_seconds, 3.25);
  assert.equal(f.calls.at(-1).payload.event, 'pause'); assert.equal(f.errors.length, 0);
});

test('a long unannounced media freeze creates no idle traffic and resumes with a fresh bounded segment', async () => {
  const f = fixture(sampledServer); f.reporter.playing(0); await f.transport.idle();
  f.advance(1);
  for (let second = 2; second <= 90; second++) { f.advance(1); await f.transport.idle(); }
  const before = f.calls.length;
  assert.equal(f.calls.filter(call => call.payload.event === 'progress').length, 1);
  assert.equal(f.calls.find(call => call.payload.event === 'progress').payload.sampled_seconds, 1);
  for (let second = 91; second <= 120; second++) f.advance(1);
  await f.transport.idle(); assert.equal(f.calls.length, before);
  f.advance(2); f.advance(3); f.reporter.transition('pause', 3); await f.transport.idle();
  const events = f.calls.filter(call => call.path.endsWith('/event')).map(call => call.payload);
  assert.deepEqual(events.slice(-4).map(event => event.event), ['buffering', 'playing', 'progress', 'pause']);
  assert.equal(events.at(-2).listened_seconds, 1); assert.equal(events.at(-2).sampled_seconds, 1);
});

test('small media-clock jitter is aggregated before conservative wall-time clipping', async () => {
  const f = fixture(sampledServer); f.reporter.playing(0); await f.transport.idle();
  f.advance(0.24, 250); f.advance(0.5, 250); f.advance(0.74, 250); f.advance(1, 250);
  f.reporter.close(1); await f.transport.idle();
  assert.equal(f.calls.find(call => call.payload.event === 'progress').payload.listened_seconds, 1);
});

for (const rate of [0.5, 1, 2]) test(`100ms rounded positions retain all observed listening at ${rate}x without crediting pause`, async () => {
  const f = fixture(sampledServer); f.reporter.playing(0, rate); await f.transport.idle();
  for (let millisecond = 50; millisecond <= 30000; millisecond += 50) {
    const position = Math.floor(millisecond * rate / 100) / 10;
    f.advance(position, 50, rate);
  }
  f.reporter.transition('pause', 30 * rate); await f.transport.idle();
  const progress = f.calls.filter(call => call.payload.event === 'progress').map(call => call.payload);
  assert.equal(progress.length, 1);
  assert.ok(Math.abs(progress[0].listened_seconds - 30) < 1e-9);
  assert.equal(progress[0].sampled_seconds, 30);
  const before = f.calls.length;
  for (let millisecond = 50; millisecond <= 30000; millisecond += 50) f.advance(30 * rate, 50, rate);
  f.reporter.progress(); await f.transport.idle();
  assert.equal(f.calls.length, before);
});

test('equal-position wall observations never credit a zero-position freeze', async () => {
  const f = fixture(sampledServer); f.reporter.playing(0); await f.transport.idle();
  for (let millisecond = 50; millisecond <= 90000; millisecond += 50) f.advance(0, 50);
  await f.transport.idle();
  assert.equal(f.calls.filter(call => call.payload.event === 'progress').length, 0);
  f.advance(0.1, 100); // Resuming after the >10s unobserved media gap starts a fresh baseline.
  f.advance(0.2, 100); f.reporter.transition('pause', 0.2); await f.transport.idle();
  const progress = f.calls.filter(call => call.payload.event === 'progress').map(call => call.payload);
  assert.equal(progress.length, 1); assert.ok(Math.abs(progress[0].listened_seconds - 0.1) < 1e-9);
  assert.ok(Math.abs(progress[0].sampled_seconds - 0.1) < 1e-9);
});
