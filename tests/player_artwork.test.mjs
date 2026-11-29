import test from 'node:test';
import assert from 'node:assert/strict';
import { youtubeCover } from '../player/static/artwork.mjs';

test('artwork URLs derive only from a strict video identity and fixed trusted host', () => {
  assert.equal(youtubeCover('dQw4w9WgXcQ'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  assert.equal(youtubeCover('dQw4w9WgXcQ', true), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  for (const id of [null, undefined, '', 'short', 'a'.repeat(12), '../dQw4w9WgX', 'https://evil.test', 'dQw4w9WgXc?']) assert.equal(youtubeCover(id), null);
});
