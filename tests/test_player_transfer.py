import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import bot
from player.store import Store, PlayerError
from player.transfer import MAX_EXPORT_BYTES, parse_export, append_tracks


class ExportTests(unittest.TestCase):
    def test_spotify_multiple_playlists_and_saved_library(self):
        data = {"playlists": [{"name": "First", "items": [{"track": {"trackName": "Song", "artistName": "Artist"}}, {"episode": {"name": "Podcast"}}]}, {"name": "Second", "items": [{"track": {"trackName": "Two", "artistName": "Other"}}]}]}
        result = parse_export(json.dumps(data).encode())['playlists']
        self.assertEqual([item['name'] for item in result], ['First', 'Second'])
        self.assertEqual(result[0]['tracks'][0]['query'], 'Artist Song')
        self.assertEqual(result[0]['omitted'], 1)
        self.assertEqual(result[1]['tracks'][0]['title'], 'Two')
        self.assertEqual(parse_export(b'{"tracks":[{"track":"Saved","artist":"Band"}]}')['playlists'][0]['tracks'][0]['title'], 'Saved')

    def test_apple_native_utf16_tabs_and_csv_quoted_names(self):
        raw = 'Name\tArtist\tAlbum\nПесня\tАртист\tАльбом\n'.encode('utf-16')
        self.assertEqual(parse_export(raw, 'Apple.txt')['playlists'][0]['tracks'][0]['artist'], 'Артист')
        raw = 'Track Name,Artist Name\r\n"Song, with comma","One, Two"\r\n'.encode()
        self.assertEqual(parse_export(raw)['playlists'][0]['tracks'][0]['title'], 'Song, with comma')
        raw = 'Название;Исполнитель\nПесня;Автор'.encode()
        self.assertEqual(parse_export(raw)['playlists'][0]['tracks'][0]['title'], 'Песня')

    def test_yandex_and_generic_text_order_duplicates_and_empty_rows(self):
        result = parse_export('Артист — Первая\n\nДругой - Вторая\nАртист — Первая'.encode())['playlists'][0]
        self.assertEqual([track['title'] for track in result['tracks']], ['Первая', 'Вторая'])
        self.assertEqual((result['source_count'], result['duplicates'], result['omitted']), (3, 1, 0))

    def test_spotify_webapi_and_invalid_artist_shapes_do_not_crash(self):
        raw = json.dumps({'tracks': {'items': [{'track': {'name': 'Title', 'artists': [{'name': 'Band'}, {'name': 4}, None]}}]}}).encode()
        self.assertEqual(parse_export(raw)['playlists'][0]['tracks'][0]['artist'], 'Band')
        for artists in ([{'name': 4}], [None], {'name': 'Unknown'}):
            with self.subTest(artists=artists), self.assertRaises(PlayerError):
                parse_export(json.dumps({'tracks': [{'name': 'Bad', 'artists': artists}]}).encode())

    def test_limits_invalid_private_links_and_formats_are_explicit(self):
        values = [b'', b'x' * (MAX_EXPORT_BYTES + 1), b'\xffbad', b'{bad', b'No delimiter', b'https://open.spotify.com/playlist/private', b'https://127.0.0.1/private', b'{"tracks":"not a list"}', b'{"tracks":[]}']
        for raw in values:
            with self.subTest(raw=raw[:35]), self.assertRaises(PlayerError) as context:
                parse_export(raw)
            self.assertEqual(context.exception.status, 400)
        with self.assertRaisesRegex(PlayerError, 'до 500'):
            parse_export(json.dumps([{'title': 'Song', 'artist': 'Artist'}] * 501).encode())
        with self.assertRaises(PlayerError):
            parse_export(json.dumps({'playlists': [{'name': 'List', 'items': []}] * 26}).encode())


class AppendTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'data.sqlite'
        self.store = Store(self.path)
        self.playlist = self.store.create_playlist(42, 'Transfer')
        for index in range(3):
            bot.record_sent_track(42, f'https://www.youtube.com/watch?v=video00000{index}', 'Artist', f'Song{index}', self.path, file_id=f'file{index}')

    def test_append_is_owner_bound_idempotent_and_preserves_existing(self):
        first = append_tracks(self.store, 42, self.playlist['id'], ['video000000'])
        self.assertEqual(first['track_ids'], ['video000000'])
        again = append_tracks(self.store, 42, self.playlist['id'], ['video000000', 'video000001'])
        self.assertEqual(again['track_ids'], ['video000000', 'video000001'])
        with self.assertRaises(PlayerError):
            append_tracks(self.store, 99, self.playlist['id'], ['video000000'])
        with self.assertRaises(PlayerError):
            append_tracks(self.store, 42, self.playlist['id'], ['not-owned'])
        self.assertEqual(self.store.playlists(42)[0]['track_ids'], ['video000000', 'video000001'])

    def test_concurrent_appends_do_not_overwrite_each_other(self):
        with ThreadPoolExecutor(max_workers=3) as pool:
            list(pool.map(lambda index: append_tracks(self.store, 42, self.playlist['id'], [f'video00000{index}']), range(3)))
        self.assertEqual(set(self.store.playlists(42)[0]['track_ids']), {'video000000', 'video000001', 'video000002'})


class TransferApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import test_player as fixtures
        self.fixtures = fixtures
        await fixtures.ApiTests.asyncSetUp(self)

    async def asyncTearDown(self):
        await self.fixtures.ApiTests.asyncTearDown(self)

    async def login(self, user=42):
        import test_player as fixtures
        return await fixtures.ApiTests.login(self, user)

    @staticmethod
    def form(raw=b'Band - Song', filename='List.txt'):
        import aiohttp
        form = aiohttp.FormData()
        form.add_field('file', raw, filename=filename, content_type='text/plain')
        return form

    async def test_preview_uses_real_authenticated_http_and_changes_no_library_or_stats(self):
        before = self.store.tracks(42)
        response = await self.client.post('/api/transfer/preview', data=self.form('Artist — Song'.encode()), headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())['playlists'][0]['tracks'][0]['title'], 'Song')
        self.assertEqual(self.store.tracks(42), before)
        self.assertEqual(self.store.playlists(42), [])
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 0)
        self.assertNotIn('server-only-file-id', await response.text())

    async def test_preview_and_append_require_session_origin_and_csrf(self):
        for headers, status in [({}, 403), ({'Origin': self.fixtures.ORIGIN}, 401), ({'Origin': self.fixtures.ORIGIN, 'Cookie': self.headers['Cookie']}, 403), ({**self.headers, 'Origin': 'https://foreign.test'}, 403)]:
            with self.subTest(headers=list(headers)):
                self.assertEqual((await self.client.post('/api/transfer/preview', data=self.form(), headers=headers)).status, status)
                self.assertEqual((await self.client.post('/api/transfer/playlists/unknown/append', json={'track_ids': ['video000071']}, headers=headers)).status, status)

    async def test_preview_rejects_oversized_malformed_and_link_inputs_without_500(self):
        for raw, status in [(b'x' * (MAX_EXPORT_BYTES + 1), 413), (b'{"tracks":[{"title":"a","artists":[{"name":3}]}]}', 400), (b'https://127.0.0.1/secret', 400)]:
            with self.subTest(size=len(raw)):
                response = await self.client.post('/api/transfer/preview', data=self.form(raw), headers=self.headers)
                self.assertEqual(response.status, status)
                self.assertIn('error', await response.json())
        response = await self.client.post('/api/transfer/preview', data=b'bad', headers={**self.headers, 'Content-Type': 'multipart/form-data'})
        self.assertEqual(response.status, 400)

    async def test_append_http_is_idempotent_and_foreign_owner_is_rejected(self):
        playlist = self.store.create_playlist(42, 'Imported')
        url = f'/api/transfer/playlists/{playlist["id"]}/append'
        for _ in range(2):
            response = await self.client.post(url, json={'track_ids': ['video000071']}, headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertEqual((await response.json())['playlist']['track_ids'], ['video000071'])
        foreign = await self.login(43)
        response = await self.client.post(url, json={'track_ids': ['video000071']}, headers=foreign)
        self.assertEqual(response.status, 404)
        self.assertEqual(self.store.playlists(42)[0]['track_ids'], ['video000071'])
