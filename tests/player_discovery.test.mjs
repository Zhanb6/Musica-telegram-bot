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

const extras = await import('../player/static/discovery.mjs');

test('video identity normalizes link variants and rejects playlist-only, foreign and malformed URLs', () => {
  for (const link of ['https://youtu.be/dQw4w9WgXcQ?t=4', 'youtube.com/watch?v=dQw4w9WgXcQ&list=x', 'https://www.youtube.com/shorts/dQw4w9WgXcQ']) assert.equal(extras.discoveryIdentity(link), 'dQw4w9WgXcQ');
  for (const link of ['https://example.com/dQw4w9WgXcQ', 'https://youtube.com/playlist?list=x', 'https://youtu.be/bad', 'song title']) assert.equal(extras.discoveryIdentity(link), null);
});

test('local search matches all words across title and performer without mutating tracks', () => {
  const tracks = [{ id: 'one', title: 'Song title', artist: 'Artist', performer: 'Guest' }, { id: 'two', title: 'Other', artist: 'Artist' }];
  assert.deepEqual(extras.localSearchTracks(tracks, 'GUEST song').map(t => t.id), ['one']);
  const miyagi = [{ id: 'm', title: 'Captain', artist: 'Miyagi' }, { id: 'h', title: 'Captain', artist: 'Miyagi', hidden: true }];
  for (const query of ['miyagi captain', 'Captain Miyagi', 'мияги', 'capt']) assert.deepEqual(extras.localSearchTracks(miyagi, query).map(t => t.id), ['m']);
  assert.deepEqual(extras.localSearchTracks(miyagi, 'yagi'), []);
  assert.equal(extras.matchesSearch({ title: 'Ёлка', artist: 'Хабиб' }, 'habib елка'), true);
  assert.deepEqual(extras.localSearchTracks(tracks, 'a'), []); assert.equal(tracks.length, 2);
});

test('recent searches are owner scoped, bounded, deduplicated and tolerate broken storage', () => {
  const values = new Map(); const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  let recent = [];
  for (let i = 0; i < 12; i++) recent = extras.rememberSearch(storage, '111', `Query ${i}`, recent);
  recent = extras.rememberSearch(storage, '111', 'QUERY 10', recent);
  assert.equal(recent.length, 8); assert.equal(recent[0], 'QUERY 10'); assert.equal(recent.filter(q => q.toLowerCase() === 'query 10').length, 1);
  assert.deepEqual(extras.readSearchRecents(storage, '222'), []);
  assert.deepEqual(extras.readSearchRecents(storage, '111'), recent);
  values.set('musica.search.v1.111', JSON.stringify([null, {}, 3, 'ok', '', 'x'.repeat(301)]));
  assert.deepEqual(extras.readSearchRecents(storage, '111'), ['ok']);
  values.set('musica.search.v1.111', 'broken'); assert.deepEqual(extras.readSearchRecents(storage, '111'), []);
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.deepEqual(extras.readSearchRecents(broken, '111'), []);
  assert.deepEqual(extras.rememberSearch(broken, '111', 'Song', []), ['Song']);
});

test('real search consumer ignores a stale response after input changes and serializes server searches', async () => {
  const vm = await import('node:vm'); const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
  const consumer = source.slice(source.indexOf('async function searchMusic('), source.indexOf('\nasync function addMusic('));
  const state = { searchRequest: 0, searchResults: [], searchRecents: [], searchFlight: null, tracks: [], userId: '111' };
  const nodes = { 'discover-query': { value: 'old search' }, 'discover-status': {} };
  const pending = []; const paths = [];
  const context = vm.createContext({ state, $: id => nodes[id], discoveryTarget, discoveryIdentity: extras.discoveryIdentity,
    localSearchTracks: extras.localSearchTracks, searchQueries: extras.searchQueries, searchStorage: () => null, rememberSearch: () => [], renderSearchRecents() {}, renderDiscover() {}, refreshLibrary() {},
    request: path => { paths.push(path); return new Promise(resolve => pending.push(resolve)); },
  });
  vm.runInContext(consumer, context);
  const first = context.searchMusic({ preventDefault() {} });
  nodes['discover-query'].value = 'new search'; state.searchRequest++;
  const second = context.searchMusic({ preventDefault() {} }); assert.equal(paths.length, 1);
  pending[0]({ results: [{ id: 'old-result' }] }); await first; await Promise.resolve();
  assert.equal(paths.length, 2); assert.equal(state.searchResults.length, 0);
  pending[1]({ results: [{ id: 'new-result' }] }); await second;
  assert.equal(state.searchResults[0].id, 'new-result');

  nodes['discover-query'].value = 'one; two; three'; paths.length = 0; pending.length = 0;
  context.request = async path => { paths.push(path); if (path.endsWith('two')) throw new Error('busy'); return { results: [{ id: path.slice(-3) }, { id: 'shared' }] }; };
  await context.searchMusic({ preventDefault() {} });
  assert.deepEqual(paths, ['/api/search?q=one', '/api/search?q=two', '/api/search?q=three']);
  assert.deepEqual(Array.from(state.searchResults, r => `${r.query}:${r.id}`), ['one:one', 'one:shared', 'three:ree']);
  assert.match(nodes['discover-status'].textContent, /two/);
});

test('several songs are split by semicolons and lines, a single link stays whole', () => {
  assert.deepEqual(extras.searchQueries(' one ;two\nthree;; one'), ['one', 'two', 'three']);
  assert.deepEqual(extras.searchQueries('Shiza, Other - Song'), ['Shiza, Other - Song']);
  const link = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&amp;t=1';
  assert.deepEqual(extras.searchQueries(link), [link]);
});

test('clearing recent searches removes only the current owner list and survives blocked storage', async () => {
  const { clearSearches, readSearchRecents, rememberSearch } = await import('../player/static/discovery.mjs');
  const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  rememberSearch(storage, '1', 'first'); rememberSearch(storage, '2', 'second');
  assert.deepEqual(clearSearches(storage, '1'), []); assert.deepEqual(readSearchRecents(storage, '1'), []); assert.deepEqual(readSearchRecents(storage, '2'), ['second']);
  assert.deepEqual(clearSearches({ removeItem() { throw new Error('blocked'); } }, '1'), []); assert.deepEqual(clearSearches(null, '1'), []);
});
