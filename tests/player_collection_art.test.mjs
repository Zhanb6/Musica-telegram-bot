import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { collectionCovers } from '../player/static/artwork.mjs';
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('function renderCollectionArt('), source.indexOf('\nfunction collectionIsCurrent('));
function node() { return { children: [], dataset: {}, classes: new Set(), setAttribute() {}, append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items.flatMap(item => item.fragment ? item.children : [item]); }, classList: { toggle() {} } }; }

test('music collage handles zero through four covers and keeps image nodes on unchanged renders', () => {
  const art = node(); const classes = new Set(); art.classList.toggle = (name, enabled) => enabled ? classes.add(name) : classes.delete(name);
  const state = { selectedArtist: null, collectionTracks: [], tracks: [] }; let images = 0;
  const context = vm.createContext({ state, collectionCovers, $: () => art, textElement: () => node(), icon: name => ({ icon: name }),
    document: { createDocumentFragment: () => ({ ...node(), fragment: true }) }, decorateArt: element => { element.textContent = 'm.'; },
    decorateTrackArt: (element, track) => { element.image = { id: track.id }; images++; },
  });
  vm.runInContext(consumer, context);
  for (let count = 0; count <= 4; count++) {
    state.collectionTracks = Array.from({ length: count }, (_, index) => ({ id: `video00000${index}`, artist: 'A' }));
    context.renderCollectionArt(false, false); assert.equal(art.children.length, count === 1 ? 1 : 4);
    assert.equal(art.children.filter(tile => tile.image).length, count);
    const previous = art.children; const calls = images; context.renderCollectionArt(false, false);
    assert.equal(art.children, previous); assert.equal(images, calls);
  }
  state.collectionTracks = ['A', 'A', 'A', 'B', 'C'].map((artist, index) => ({ id: `video00001${index}`, artist }));
  context.renderCollectionArt(false, false); assert.deepEqual(art.children.map(tile => tile.image.id), ['video000010', 'video000013', 'video000014', 'video000011']);
  state.selectedArtist = 'A'; state.tracks = [{ id: 'video000010', artist: 'B' }, { id: 'video000011', artist: 'A', hidden: true }, { id: 'video000012', artist: 'A' }];
  context.renderCollectionArt(false, true); assert.equal(art.children[0].image.id, 'video000012');
  context.renderCollectionArt(true, true); assert.equal(art.children[0].icon, 'heart');
  state.selectedArtist = null; state.collectionTracks = [{ id: 'video000010', artist: 'B' }, { id: 'video000011', artist: 'B' }, { id: 'video000012', artist: 'A' }];
  context.renderCollectionArt(false, true); assert.deepEqual(art.children.filter(tile => tile.image).map(tile => tile.image.id), ['video000010', 'video000012']);
  state.collectionTracks = []; context.renderCollectionArt(false, true); assert.equal(art.children[0].icon, 'artists');
});
