import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedResume, newestResume, readResume, writeResume, playbackFailure } from '../player/static/resume.mjs';
const tracks = [{ id: 'a', duration_seconds: 100 }, { id: 'hidden', hidden: true }, { id: 'blocked', supported: false }];

test('Continue only offers valid owned available unfinished music, never auto audio', () => {
  assert.equal(ownedResume({ track_id: 'a', position: 30 }, tracks).position, 30);
  for (const value of [null, { track_id: 'foreign', position: 3 }, { track_id: 'hidden', position: 3 }, { track_id: 'blocked', position: 3 }, { track_id: 'a', position: Infinity }, { track_id: 'a', position: -1 }, { track_id: 'a', position: 100 }, { track_id: 'a', position: 3, completed: true }]) assert.equal(ownedResume(value, tracks), null);
});

test('local offline resume is owner scoped and newest actual timestamp wins', () => {
  const values = new Map(); const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const local = { track_id: 'a', position: 40, updated_at: '2026-11-29T11:00:00Z' }, remote = { track_id: 'a', position: 20, updated_at: '2026-11-29T10:00:00Z' };
  writeResume(storage, '111', local); assert.equal(readResume(storage, '222', tracks), null); assert.equal(readResume(storage, '111', tracks).position, 40);
  assert.equal(newestResume(remote, local, tracks).position, 40); assert.equal(newestResume({ ...remote, updated_at: '2026-11-29T12:00:00Z' }, local, tracks).position, 20);
  values.set('musica.resume.v1.111', 'bad'); assert.equal(readResume(storage, '111', tracks), null);
});

test('playback failures distinguish blocked policy from network/codec without fake playing', () => {
  assert.equal(playbackFailure({ name: 'NotAllowedError' }).kind, 'policy');
  assert.match(playbackFailure({ code: 2 }).message, /соединение/); assert.match(playbackFailure({ code: 4 }).message, /недоступно/);
});

test('a newer completed record suppresses an older unfinished device/server offer', () => {
  const old = { track_id: 'a', position: 30, updated_at: '2026-11-29T10:00:00Z' };
  const done = { track_id: 'a', position: 100, completed: true, updated_at: '2026-11-29T11:00:00Z' };
  assert.equal(newestResume(done, old, tracks), null); assert.equal(newestResume(old, done, tracks), null);
});
