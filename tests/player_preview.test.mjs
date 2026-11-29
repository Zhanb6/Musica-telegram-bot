import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPlayback } from '../player/static/preview.mjs';

const current = { id: 'playing', duration_seconds: 99 };
const media = { duration: 120, currentTime: 45, paused: false, ended: false, readyState: 4 };

test('a different preview never borrows another playing track position or seek controls', () => {
  assert.deepEqual(previewPlayback({ id: 'preview', duration_seconds: 200 }, current, media), {
    isCurrent: false, duration: 200, position: 0, playing: false, canSeek: false,
  });
  assert.equal(media.currentTime, 45);
  assert.equal(media.paused, false);
});

test('current track preview shares actual media duration, position and playing state', () => {
  assert.deepEqual(previewPlayback(current, current, media), {
    isCurrent: true, duration: 120, position: 45, playing: true, canSeek: true,
  });
  assert.equal(previewPlayback(current, current, { ...media, paused: true }).playing, false);
  assert.equal(previewPlayback(current, current, { ...media, ended: true }).playing, false);
});

test('metadata preview works before any audio exists and seeking waits for loaded media', () => {
  assert.deepEqual(previewPlayback(current, null, null), {
    isCurrent: false, duration: 99, position: 0, playing: false, canSeek: false,
  });
  assert.equal(previewPlayback(current, current, { ...media, duration: NaN, readyState: 0 }).canSeek, false);
  assert.equal(previewPlayback(current, current, { ...media, duration: NaN, readyState: 0 }).duration, 99);
});
