import test from 'node:test';
import assert from 'node:assert/strict';
import { discoveryTarget } from '../player/static/discovery.mjs';

test('an exact YouTube link is an import target regardless of search indexing', () => {
  const url = 'https://www.youtube.com/watch?v=video000998';
  assert.deepEqual(discoveryTarget(url), { kind: 'link', url });
  assert.deepEqual(discoveryTarget('https://youtu.be/video000998?t=15'), { kind: 'link', url: 'https://youtu.be/video000998?t=15' });
});

test('scheme-less YouTube links preserve selected video identity', () => {
  assert.deepEqual(discoveryTarget('  music.youtube.com/watch?v=video000998  '), { kind: 'link', url: 'https://music.youtube.com/watch?v=video000998' });
});

test('ordinary song and artist queries remain searchable', () => {
  assert.deepEqual(discoveryTarget('  вышел покурить ooes  '), { kind: 'search', query: 'вышел покурить ooes' });
  assert.deepEqual(discoveryTarget('AC/DC'), { kind: 'search', query: 'AC/DC' });
});

test('invalid and foreign links report a clear error instead of searching for unrelated songs', () => {
  for (const value of ['https://', 'https://example.com/song', 'https://youtube.com.evil.test/watch?v=video000998', 'javascript:alert(1)', 'https://name:password@youtube.com/watch?v=video000998']) {
    assert.throws(() => discoveryTarget(value), /ссылк/);
  }
});
