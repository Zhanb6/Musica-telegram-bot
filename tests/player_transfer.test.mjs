import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistTransfer, MAX_EXPORT_BYTES, existingTransferTrack } from '../player/static/transfer.mjs';

const rows = [
  { title: 'Saved', artist: 'Band', query: 'Band Saved' },
  { title: 'New', artist: 'Other', query: 'Other New' },
  { title: 'Later', artist: 'Other', query: 'Other Later' },
];
const candidate = { id: 'abcdefghijk', title: 'Chosen version', artist: 'Other', url: 'https://www.youtube.com/watch?v=abcdefghijk' };
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function setup(request = async () => ({}), tracks = []) {
  let owner = '42:1'; let saved = 0; const calls = [];
  const session = new PlaylistTransfer({ request: async (...args) => { calls.push(args); return request(...args); }, getIdentity: () => owner,
    getTracks: () => tracks, onSaved: async () => { saved++; }, openContent() {}, isVisible: () => false, sleep: async () => {}, now: () => 0 });
  session.changed = () => {};
  session.playlists = [{ name: 'Imported', tracks: rows, source_count: rows.length, duplicates: 0, omitted: 0 }]; session.choosePlaylist(0);
  return { session, calls, owner: value => { owner = value; }, saved: () => saved };
}

test('only an unambiguous exact full performer/title match is reused; hidden is not selected', () => {
  const tracks = [{ id: 'saved', title: 'Saved', artist: 'Group', performer: 'Band' }];
  assert.equal(existingTransferTrack(rows[0], tracks).id, 'saved');
  assert.equal(existingTransferTrack(rows[0], [...tracks, { ...tracks[0], id: 'duplicate' }]), null);
  const { session } = setup(undefined, [{ ...tracks[0], hidden: true }]);
  assert.equal(session.rows[0].chosen, null);
  assert.match(session.rows[0].message, /скрыта/);
});

test('searching never auto-selects the first match and no download starts without review', async () => {
  const { session, calls } = setup(async path => { assert.match(path, /^\/api\/search/); return { results: [candidate] }; });
  await session.searchAll();
  assert.equal(session.rows[1].candidates.length, 1);
  assert.equal(session.rows[1].chosen, null);
  await session.run();
  assert.equal(calls.length, 3);
  assert.match(session.message, /Сначала выбери/);
});

test('selected rows transfer serially in source order, reuse owned audio and persist canonical job ID', async () => {
  const appends = []; let polls = 0;
  const { session, calls } = setup(async (path, data) => {
    if (path === '/api/playlists') return { playlist: { id: 'list', name: 'Imported', track_ids: [] } };
    if (path === '/api/library/add') return { job: { id: 'job', status: 'queued' } };
    if (path === '/api/jobs/job') { polls++; return { job: { id: 'job', status: 'done', track_id: 'canonical' } }; }
    if (path.endsWith('/append')) { appends.push(data.track_ids[0]); return { playlist: { id: 'list', name: 'Imported', track_ids: [...appends] } }; }
    throw new Error(`Unexpected ${path}`);
  }, [{ id: 'saved', title: 'Saved', artist: 'Band' }]);
  session.rows[1].chosen = candidate; session.rows[1].selected = true;
  await session.run();
  assert.deepEqual(appends, ['saved', 'canonical']);
  assert.equal(polls, 1); assert.equal(calls.filter(([path]) => path === '/api/library/add').length, 1);
  assert.equal(session.rows[0].saved, true); assert.equal(session.rows[1].saved, true); assert.equal(session.rows[2].saved, false);
  assert.equal(calls.some(([path]) => /playback|player-state|visibility/.test(path)), false);
});

test('a failed append retains completed download and retries it without downloading again', async () => {
  let fail = true; let downloads = 0;
  const { session } = setup(async path => {
    if (path === '/api/playlists') return { playlist: { id: 'list', name: 'Imported' } };
    if (path === '/api/library/add') { downloads++; return { job: { id: 'job', status: 'done', track_id: 'canonical' } }; }
    if (path.endsWith('/append')) { if (fail) throw new Error('Network'); return { playlist: { id: 'list', name: 'Imported', track_ids: ['canonical'] } }; }
  });
  session.rows[1].chosen = candidate; session.rows[1].selected = true;
  await session.run(); assert.equal(session.rows[1].saved, false); assert.equal(session.rows[1].trackId, 'canonical');
  fail = false; await session.run(); assert.equal(session.rows[1].saved, true); assert.equal(downloads, 1);
});

test('failed job stops later tracks and permits a real retry', async () => {
  let failed = true; let downloads = 0;
  const { session } = setup(async path => {
    if (path === '/api/playlists') return { playlist: { id: 'list', name: 'Imported' } };
    if (path === '/api/library/add') { downloads++; return { job: failed ? { id: 'job', status: 'error', message: 'Unavailable' } : { id: 'job2', status: 'done', track_id: 'canonical' } }; }
    if (path.endsWith('/append')) return { playlist: { id: 'list', name: 'Imported', track_ids: ['canonical'] } };
  });
  for (const row of session.rows.slice(1)) { row.chosen = candidate; row.selected = true; }
  await session.run(); assert.equal(downloads, 1); assert.match(session.rows[1].error, /Unavailable/); assert.equal(session.rows[1].jobId, null);
  failed = false; await session.run(); assert.equal(downloads, 3); assert.equal(session.rows[2].saved, true);
});

test('stop finishes the current accepted track and does not enqueue the next', async () => {
  const { session, calls } = setup(async path => {
    if (path === '/api/playlists') return { playlist: { id: 'list', name: 'Imported' } };
    if (path === '/api/library/add') return { job: { id: 'job', status: 'done', track_id: 'canonical' } };
    if (path.endsWith('/append')) { session.stopRequested = true; return { playlist: { id: 'list', name: 'Imported', track_ids: ['canonical'] } }; }
  });
  for (const row of session.rows.slice(1)) { row.chosen = candidate; row.selected = true; }
  await session.run(); assert.equal(session.rows[1].saved, true); assert.equal(session.rows[2].saved, false);
  assert.equal(calls.filter(([path]) => path === '/api/library/add').length, 1);
});

test('owner or generation change prevents old async results, append and refresh', async () => {
  const pending = deferred();
  const { session, owner, calls, saved } = setup(async path => path === '/api/playlists' ? pending.promise : assert.fail('No old append'));
  session.rows[1].chosen = candidate; session.rows[1].selected = true;
  const run = session.run(); owner('43:2'); session.reset();
  pending.resolve({ playlist: { id: 'old-list', name: 'Old' } }); await run;
  assert.equal(session.playlist, null); assert.equal(calls.length, 1); assert.equal(saved(), 0);
});

test('stale search results after selecting a different file cannot populate its rows', async () => {
  const pending = deferred(); const { session } = setup(async () => pending.promise);
  const old = session.rows[1]; const search = session.searchRow(old); session.reset();
  pending.resolve({ results: [candidate] }); await search;
  assert.deepEqual(session.rows, []); assert.deepEqual(old.candidates, []);
});

test('empty and oversized files are rejected before upload; valid preview has no downloads', async () => {
  const { session, calls } = setup(async () => ({ playlists: [{ name: 'New list', tracks: rows }] }));
  await session.load(new File([], 'empty.txt')); await session.load({ size: MAX_EXPORT_BYTES + 1 });
  assert.equal(calls.length, 0);
  await session.load(new File(['Band — Saved'], 'List.txt'));
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/api/transfer/preview'); assert.equal(calls[0][2].formData, true);
  assert.equal(session.playlists[0].name, 'New list'); assert.equal(session.busy, false);
});

test('public playlist link opens metadata preview only without autoplay or persistence', async () => {
  const { session, calls } = setup(async () => ({ playlists: [{ name: 'Public', tracks: rows, source: { complete: true, requires_acknowledgement: false } }] }));
  session.url = ' https://open.spotify.com/playlist/4EJ9zrQWUEDPUjnuBf8LJd ';
  await session.loadLink();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/transfer/link');
  assert.equal(calls[0][1].url, session.url.trim());
  assert.equal(session.playlists[0].name, 'Public');
  assert.equal(session.rows[0].chosen, null);
  assert.equal(session.busy, false);
});

test('partial or unknown source requires explicit consent before search or selected transfer', async () => {
  const { session, calls } = setup(async path => path.startsWith('/api/search') ? { results: [candidate] } : assert.fail('No implicit transfer'));
  session.playlists[0].source = { complete: false, requires_acknowledgement: true, total_tracks: 200, loaded_tracks: 100 };
  session.rows[1].chosen = candidate; session.rows[1].selected = true;
  await session.run(); await session.searchAll(); await session.searchRow(session.rows[0]);
  assert.equal(calls.length, 0);
  session.coverageAccepted = true;
  await session.searchRow(session.rows[0]);
  assert.equal(calls.length, 1);
  session.choosePlaylist(0);
  assert.equal(session.coverageAccepted, false);
  assert.equal(session.coverageReady(), false);
});

test('link error unlocks retry and late old-owner preview cannot populate the new session', async () => {
  const pending = deferred(); let failed = true;
  const { session, owner } = setup(async () => { if (failed) throw new Error('Плейлист закрыт'); return pending.promise; });
  session.url = 'https://music.yandex.ru/playlists/30074069-1756-72a5-99eb-5e6929914768';
  await session.loadLink();
  assert.equal(session.busy, false); assert.match(session.message, /закрыт/);
  failed = false; const run = session.loadLink(); owner('99:2'); session.reset();
  pending.resolve({ playlists: [{ name: 'Old owner', tracks: rows }] }); await run;
  assert.deepEqual(session.playlists, []); assert.deepEqual(session.rows, []); assert.equal(session.coverageAccepted, false);
});
