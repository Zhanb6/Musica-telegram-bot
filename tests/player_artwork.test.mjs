import test from 'node:test';
import assert from 'node:assert/strict';
import { youtubeCover } from '../player/static/artwork.mjs';

test('artwork URLs derive only from a strict video identity and fixed trusted host', () => {
  assert.equal(youtubeCover('dQw4w9WgXcQ'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  assert.equal(youtubeCover('dQw4w9WgXcQ', true), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  for (const id of [null, undefined, '', 'short', 'a'.repeat(12), '../dQw4w9WgX', 'https://evil.test', 'dQw4w9WgXc?']) assert.equal(youtubeCover(id), null);
});

test('collection covers stay distinct, ordered and restricted to the selected artist and valid IDs', async () => {
  const { collectionCovers } = await import('../player/static/artwork.mjs');
  const tracks = [{ id: 'video000001', artist: 'A' }, { id: 'video000002', artist: 'B' }, { id: 'video000001', artist: 'A' }, { id: 'invalid', artist: 'A' }, { id: 'video000003', artist: 'A' }];
  assert.deepEqual(collectionCovers(tracks).map(track => track.id), ['video000001', 'video000002', 'video000003']);
  assert.deepEqual(collectionCovers(tracks, 'A').map(track => track.id), ['video000001', 'video000003']);
  assert.deepEqual(collectionCovers([], 'A'), []);
});
