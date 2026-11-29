import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the real nested-action API consumer without Telegram/DOM bootstrap.
const source = await readFile(new URL('../player/static/app.js', import.meta.url), 'utf8');
const consumer = source.slice(source.indexOf('function openTrackActions('), source.indexOf('\nfunction choosePlaylist('));

for (const initial of [false, true]) for (const paused of [false, true]) {
  test(`${initial ? 'removing' : 'adding'} a favorite updates the open preview with ${paused ? 'paused audio' : 'no audio events'}`, async () => {
    const track = { id: 'preview', title: 'Selected song', artist: 'Artist', supported: true };
    const audio = paused ? { paused: true } : null;
    const current = paused ? { id: 'other-song' } : null;
    const preferences = { queue: ['pending'], context: ['other-song'] };
    const state = { favorites: new Set(initial ? [track.id] : []), preview: track, current, audio, preferences };
    const operations = [];
    const updates = [];
    const calls = [];
    const context = vm.createContext({
      state, track,
      $: () => ({ append() {}, replaceChildren() {} }), decorateTrackArt() {},
      openActions: () => ({ append() {} }),
      textElement: () => ({ append() {}, setAttribute() {} }),
      actionButton: (_label, operation) => { operations.push(operation); return {}; },
      request: async (path, payload) => {
        calls.push({ path, payload });
        return { track_ids: initial ? [] : [track.id] };
      },
      renderLibrary() {}, renderPlaylists() {},
      updateTrackDetails: () => updates.push({ id: state.preview.id, favorite: state.favorites.has(state.preview.id) }),
    });
    vm.runInContext(`${consumer}\nopenTrackActions(track);`, context);
    await operations[0]();
    assert.equal(calls[0].path, '/api/favorites');
    assert.equal(calls[0].payload.track_id, track.id);
    assert.equal(calls[0].payload.favorite, !initial);
    assert.deepEqual(updates, [{ id: track.id, favorite: !initial }]);
    assert.equal(state.preview, track);
    assert.equal(state.current, current);
    assert.equal(state.audio, audio);
    assert.equal(state.preferences, preferences);
    assert.deepEqual(preferences.queue, ['pending']);
    if (audio) assert.equal(audio.paused, true);
  });
}
