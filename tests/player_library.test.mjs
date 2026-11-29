import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryTracks, groupArtists, ownedArtistTopics } from '../player/static/library.mjs';

const library = libraryTracks([
  { id: 'first', title: 'Песня Б', artist: 'Артист Б', performer: 'Полные credits, соавтор' },
  { id: 'second', title: 'Песня А', artist: 'Артист А' },
  { id: 'third', title: 'Другая песня Б', artist: 'Артист Б' },
]);

test('artist browser groups by primary library artist and preserves owned track identities', () => {
  const groups = groupArtists(library);
  assert.deepEqual(groups.map(group => [group.id, group.tracks.map(track => track.id)]), [['Артист Б', ['first', 'third']], ['Артист А', ['second']]]);
  assert.equal(groups[0].tracks[0].performer, 'Полные credits, соавтор');
});

test('artist counts reflect the filtered library, including favorite-only and empty results', () => {
  const favorites = new Set(['second', 'third']);
  assert.deepEqual(groupArtists(library.filter(track => favorites.has(track.id))).map(group => group.tracks.length), [1, 1]);
  assert.deepEqual(groupArtists(library.filter(track => track.title.includes('Другая'))).map(group => group.name), ['Артист Б']);
  assert.deepEqual(groupArtists([]), []);
});

test('group IDs remain stable across sorting and label Unicode stays complete', () => {
  const name = 'Длинный артист — MORGENSHTERN & bonapart 🎧 '.repeat(5).trim();
  const groups = groupArtists([...library, { id: 'long', artist: name }], 'artist');
  assert.equal(groups.find(group => group.id === name).name, name);
  assert.deepEqual(groupArtists(library, 'artist').map(group => group.id), ['Артист А', 'Артист Б']);
  assert.deepEqual(library.map(track => track.id), ['first', 'second', 'third']);
});

test('legacy null or blank labels remain browsable without rewriting stable track IDs', () => {
  const tracks = libraryTracks([{ id: 'legacy', title: null, artist: null, performer: null }, { id: 'blank', artist: '  ', title: 'Есть название' }]);
  assert.equal(tracks[0].title, 'Без названия');
  assert.equal(tracks[0].performer, '');
  const groups = groupArtists(tracks);
  assert.equal(groups[0].name, 'Без исполнителя');
  assert.deepEqual(groups[0].tracks.map(track => track.id), ['legacy', 'blank']);
});


test('selectable artists come only from actual positive topic metadata, never raw performer credits', () => {
  const tracks = libraryTracks([...library, { id: 'unknown', artist: 'NoName' }, { id: 'misc', artist: null }]);
  const topics = ownedArtistTopics(tracks, [
    { artist: 'Артист Б', thread_id: 42 },
    { artist: 'Полные credits, соавтор', thread_id: 43 },
    { artist: 'Артист А', thread_id: -1 },
    { artist: 'Артист А', thread_id: '123' },
    { artist: 'NoName', thread_id: 44 },
    { artist: 'Без исполнителя', thread_id: 45 },
  ]);
  assert.deepEqual([...topics], [['Артист Б', 42]]);
  assert.deepEqual(groupArtists(tracks.filter(track => topics.has(track.artist))).map(group => group.name), ['Артист Б']);
  assert.equal(tracks.length, 5); // Unassigned songs remain in the whole library.
  assert.deepEqual([...ownedArtistTopics(tracks)], []);
});
