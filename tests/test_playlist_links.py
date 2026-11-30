import asyncio
import base64
import json
import time
import unittest
from unittest.mock import AsyncMock, patch

from player.playlist_links import (
    MAX_PAGE_BYTES, MAX_TOTAL_BYTES, SPOTIFY_QUERY_URL, PlaylistLinks, PublicResolver,
    apple_playlist, normalize_link, result, spotify_embed, spotify_page, yandex_identity, yandex_playlist,
)
from player.store import PlayerError


SPOTIFY = '4EJ9zrQWUEDPUjnuBf8LJd'
UUID = '30074069-1756-72a5-99eb-5e6929914768'
APPLE = 'pl.567c541f63414e798be5cf214e155557'
TOKEN = 'ANONYMOUS_TEST_SESSION_NOT_A_REAL_TOKEN'


def track(number):
    return {'itemV2': {'data': {'uri': f'spotify:track:{number:022d}', 'name': f'Song {number}', 'artists': {'items': [{'profile': {'name': 'Artist'}}]}}}}


def page(offset=0, total=200, revision='same', identity=SPOTIFY, amount=None):
    amount = min(100, total - offset) if amount is None else amount
    return {'data': {'playlistV2': {'__typename': 'Playlist', 'uri': f'spotify:playlist:{identity}', 'name': 'Public playlist', 'revisionId': revision,
                                  'content': {'items': [track(n) for n in range(offset, offset + amount)], 'totalCount': total,
                                              'pagingInfo': {'offset': offset, 'limit': 100}}}}}


def session(**updates):
    return {'isAnonymous': True, 'accessToken': TOKEN, 'accessTokenExpirationTimestampMs': (time.time() + 600) * 1000, **updates}


class Content:
    def __init__(self, body):
        self.body = body
        self.read = False

    async def iter_chunked(self, size):
        self.read = True
        for index in range(0, len(self.body), size):
            yield self.body[index:index + size]


class Response:
    def __init__(self, value=b'', status=200, headers=None):
        self.status, self.headers = status, headers or {}
        self.content = Content(value if isinstance(value, bytes) else json.dumps(value).encode())

    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass


class Client:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append(('GET', url, kwargs))
        return next(self.responses)

    def post(self, url, **kwargs):
        self.calls.append(('POST', url, kwargs))
        return next(self.responses)


class LinkParsingTests(unittest.TestCase):
    def test_only_supported_https_playlist_hosts_and_paths_are_accepted(self):
        urls = [f'https://open.spotify.com/intl-ru/playlist/{SPOTIFY}?si=shared', f'https://OPEN.SPOTIFY.COM/playlist/{SPOTIFY}',
                f'https://open.spotify.com/embed/playlist/{SPOTIFY}', 'https://spotify.link/abcDEF123',
                f'https://music.yandex.kz/playlists/{UUID}', 'https://music.yandex.ru/users/some-user/playlists/12',
                f'https://music.apple.com/us/playlist/a-public-name/{APPLE}']
        for url in urls:
            with self.subTest(url=url): self.assertIn(normalize_link(url)['service'], {'spotify', 'yandex', 'apple'})
        bad = [None, 4, '', 'http://open.spotify.com/playlist/' + SPOTIFY, 'https://127.0.0.1/playlist/' + SPOTIFY,
               'https://open.spotify.com.evil.test/playlist/' + SPOTIFY, 'https://open.spotify.com@evil.test/playlist/' + SPOTIFY,
               'https://user@open.spotify.com/playlist/' + SPOTIFY, 'https://open.spotify.com:443/playlist/' + SPOTIFY,
               'https://open.spotify.com/playlist/' + SPOTIFY + '#fragment', 'https://open.spotify.com/track/' + SPOTIFY,
               f'https://music.apple.com/us/playlist/a%00name/{APPLE}', f'https://music.apple.com/us/playlist/a%5cname/{APPLE}',
               f'https://music.apple.com/us/playlist/%2e%2e/{APPLE}', f'https://api.music.yandex.net/users/42/playlists/1']
        for url in bad:
            with self.subTest(url=url), self.assertRaises(PlayerError): normalize_link(url)

    def test_spotify_main_and_embed_bind_requested_playlist_not_recommendations(self):
        value = {'entities': {'items': {f'spotify:playlist:{SPOTIFY}': {'name': 'Small', 'content': {'totalCount': 2, 'items': [track(1), track(2)]}}}}}
        html = '<script id="initialState" type="text/plain">' + base64.b64encode(json.dumps(value).encode()).decode() + '</script>'
        parsed = spotify_page(html, SPOTIFY)
        self.assertEqual(parsed['total'], 2)
        self.assertEqual([item['title'] for item in parsed['records']], ['Song 1', 'Song 2'])
        self.assertIsNone(spotify_page(html, 'x' * 22))
        embed = {'props': {'pageProps': {'state': {'data': {'entity': {'type': 'playlist', 'id': SPOTIFY, 'name': 'Small', 'trackList': [{'title': 'Song', 'subtitle': 'Artist'}]}}, 'settings': {'session': session()}}}}}
        html = '<script id="__NEXT_DATA__">' + json.dumps(embed) + '</script>'
        self.assertEqual(spotify_embed(html, SPOTIFY)['records'][0]['artist'], 'Artist')
        with self.assertRaises(PlayerError): spotify_embed(html, 'x' * 22)

    def test_yandex_flight_structured_metadata_identity_and_api_order(self):
        item = {'playlistUuid': UUID, 'visibility': 'public', 'uid': 42, 'kind': 12, 'available': True}
        flight = '1f:' + json.dumps(['$', {'preloadedPlaylistByUuid': item}]) + '\n'
        html = '<script>self.__next_f.push(' + json.dumps([1, flight]) + ')</script>'
        self.assertEqual(yandex_identity(html, UUID), ('42', '12'))
        fake = '1f:' + json.dumps({'description': json.dumps({'preloadedPlaylistByUuid': item})}) + '\n'
        with self.assertRaises(PlayerError): yandex_identity('<script>self.__next_f.push(' + json.dumps([1, fake]) + ')</script>', UUID)
        value = {'result': {**item, 'title': 'Public', 'trackCount': 3, 'pager': {'total': 99},
                            'tracks': [{'originalIndex': n, 'track': {'title': title, 'artists': [{'name': 'Band'}]}} for n, title in [(0, 'First'), (8, 'Second'), (9, 'First')]]}}
        link = normalize_link(f'https://music.yandex.ru/playlists/{UUID}')
        parsed = yandex_playlist(value, link)['playlists'][0]
        self.assertEqual([row['title'] for row in parsed['tracks']], ['First', 'Second'])
        self.assertEqual(parsed['duplicates'], 1)
        self.assertTrue(parsed['source']['complete'])
        value['result']['visibility'] = 'private'
        with self.assertRaises(PlayerError): yandex_playlist(value, link)

    def test_yandex_versions_remain_distinct_and_invalid_metadata_is_explicitly_omitted(self):
        link = normalize_link(f'https://music.yandex.ru/playlists/{UUID}')
        value = {'result': {'playlistUuid': UUID, 'visibility': 'public', 'title': 'Versions', 'trackCount': 3,
                            'tracks': [{'track': {'title': 'Song', 'version': version, 'artists': [{'name': 'Band'}]}} for version in ['Original', 'Remix']]
                                      + [{'track': {'title': 'x' * 501, 'artists': [{'name': 'Band'}]}}]}}
        parsed = yandex_playlist(value, link)['playlists'][0]
        self.assertEqual([item['title'] for item in parsed['tracks']], ['Song (Original)', 'Song (Remix)'])
        self.assertEqual(parsed['omitted'], 1)
        self.assertFalse(parsed['source']['complete'])

    def test_apple_header_count_and_track_ids_are_bound_to_playlist(self):
        link = normalize_link(f'https://music.apple.com/us/playlist/name/{APPLE}')
        value = {'data': [{'data': {'sections': [
            {'itemKind': 'containerDetailHeaderLockup', 'items': [{'title': 'Apple', 'trackCount': 2, 'contentDescriptor': {'identifiers': {'storeAdamID': APPLE}}}]},
            {'itemKind': 'trackLockup', 'items': [{'id': f'track-lockup - {APPLE} - {n}', 'title': f'Song{n}', 'artistName': 'Band'} for n in range(2)]},
            {'itemKind': 'trackLockup', 'items': [{'id': 'track-lockup - pl.other - 1', 'title': 'Recommended', 'artistName': 'Other'}]},
        ]}}]}
        html = '<script id="serialized-server-data">' + json.dumps(value) + '</script>'
        parsed = apple_playlist(html, link)['playlists'][0]
        self.assertEqual([row['title'] for row in parsed['tracks']], ['Song0', 'Song1'])
        self.assertTrue(parsed['source']['complete'])
        with self.assertRaises(PlayerError): apple_playlist(html, {**link, 'id': 'pl.other-id'})

    def test_partial_unknown_missing_and_over_limit_never_claim_complete(self):
        link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        rows = [{'title': f'Song{n}', 'artist': 'Band'} for n in range(501)]
        for total in (None, 600):
            parsed = result(link, 'Large', rows, total)['playlists'][0]
            self.assertEqual(len(parsed['tracks']), 500)
            self.assertFalse(parsed['source']['complete'])
            self.assertTrue(parsed['source']['requires_acknowledgement'])
        parsed = result(link, 'Missing', [rows[0], {}], 2)['playlists'][0]
        self.assertEqual(parsed['omitted'], 1)
        self.assertEqual(parsed['source']['missing_tracks'], 1)
        self.assertFalse(parsed['source']['complete'])

    def test_raw_count_is_checked_before_preview_limit_can_manufacture_equality(self):
        link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        rows = [{'title': f'Song{n}', 'artist': 'Band'} for n in range(501)]
        with self.assertRaises(PlayerError) as error:
            result(link, 'Inconsistent source', rows, 500)
        self.assertEqual(error.exception.status, 422)
        self.assertIn('несогласованный', error.exception.message)
        complete = result(link, 'Exactly the limit', rows[:500], 500)['playlists'][0]['source']
        self.assertTrue(complete['complete'])
        self.assertFalse(complete['requires_acknowledgement'])
        for total in (501, 600, None):
            with self.subTest(total=total):
                coverage = result(link, 'Capped source', rows, total)['playlists'][0]['source']
                self.assertEqual(coverage['loaded_tracks'], 500)
                self.assertFalse(coverage['complete'])
                self.assertTrue(coverage['requires_acknowledgement'])

    def test_actual_apple_and_yandex_parsers_reject_inconsistent_oversized_counts(self):
        rows = [{'title': f'Song{n}', 'artist': 'Band'} for n in range(501)]
        apple_link = normalize_link(f'https://music.apple.com/us/playlist/name/{APPLE}')
        yandex_link = normalize_link(f'https://music.yandex.ru/playlists/{UUID}')
        for declared, received in [(500, 501), (500, 500), (501, 501), (600, 501)]:
            apple = {'data': [{'data': {'sections': [
                {'itemKind': 'containerDetailHeaderLockup', 'items': [{'title': 'Apple boundary', 'trackCount': declared, 'contentDescriptor': {'identifiers': {'storeAdamID': APPLE}}}]},
                {'itemKind': 'trackLockup', 'items': [{'id': f'track-lockup - {APPLE} - {n}', 'title': row['title'], 'artistName': row['artist']} for n, row in enumerate(rows[:received])]},
            ]}}]}
            html = '<script id="serialized-server-data">' + json.dumps(apple) + '</script>'
            yandex = {'result': {'playlistUuid': UUID, 'visibility': 'public', 'title': 'Yandex boundary', 'trackCount': declared,
                                 'tracks': [{'track': row} for row in rows[:received]]}}
            for service, parse in [('apple', lambda: apple_playlist(html, apple_link)), ('yandex', lambda: yandex_playlist(yandex, yandex_link))]:
                with self.subTest(service=service, declared=declared, received=received):
                    if declared < received:
                        with self.assertRaises(PlayerError) as error:
                            parse()
                        self.assertEqual(error.exception.code, 'playlist_unavailable')
                    else:
                        coverage = parse()['playlists'][0]['source']
                        self.assertEqual(coverage['complete'], declared == received == 500)
                        self.assertEqual(coverage['requires_acknowledgement'], declared != 500)


class LinkTransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_resolver_rejects_any_private_reserved_or_mixed_answer(self):
        resolver = PublicResolver()
        for addresses in (['127.0.0.1'], ['::1'], ['169.254.169.254'], ['10.0.0.1'], ['93.184.216.34', '192.168.1.1'], ['224.0.0.1']):
            with self.subTest(addresses=addresses), patch('aiohttp.resolver.DefaultResolver.resolve', new=AsyncMock(return_value=[{'host': host} for host in addresses])):
                with self.assertRaises(OSError): await resolver.resolve('open.spotify.com', 443)
        with patch('aiohttp.resolver.DefaultResolver.resolve', new=AsyncMock(return_value=[{'host': '93.184.216.34'}])):
            self.assertEqual((await resolver.resolve('open.spotify.com', 443))[0]['host'], '93.184.216.34')
        await resolver.close()

    async def test_redirects_are_revalidated_and_never_reach_other_host_or_scheme(self):
        service = PlaylistLinks()
        for destination in ['https://127.0.0.1/secret', 'http://open.spotify.com/playlist/' + SPOTIFY, f'https://music.apple.com/us/playlist/name/{APPLE}']:
            client = Client([Response(status=302, headers={'Location': destination})])
            with self.subTest(destination=destination), self.assertRaises(PlayerError):
                await service._fetch(client, f'https://open.spotify.com/playlist/{SPOTIFY}', 'spotify', {'requests': 0, 'bytes': 0})
            self.assertEqual(len(client.calls), 1)
            self.assertFalse(client.calls[0][2]['allow_redirects'])

    async def test_body_and_total_budgets_compressed_response_and_rate_limit(self):
        service = PlaylistLinks()
        for response, budget in [(Response(b'x' * (MAX_PAGE_BYTES + 1)), {'requests': 0, 'bytes': 0}),
                                 (Response(b'xx'), {'requests': 0, 'bytes': MAX_TOTAL_BYTES - 1}),
                                 (Response(b'compressed', headers={'Content-Encoding': 'gzip'}), {'requests': 0, 'bytes': 0}),
                                 (Response(status=429), {'requests': 0, 'bytes': 0})]:
            with self.subTest(status=response.status), self.assertRaises(PlayerError):
                await service._fetch(Client([response]), f'https://open.spotify.com/playlist/{SPOTIFY}', 'spotify', budget)

    async def test_spotify_full_pagination_uses_fixed_post_and_never_exposes_token(self):
        client = Client([Response(page(0)), Response(page(100))])
        service = PlaylistLinks(); link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        value = await service._spotify_pages(client, link, session(), {'requests': 0, 'bytes': 0})
        self.assertEqual(len(value['records']), 200)
        self.assertFalse(value['partial'])
        self.assertEqual([call[2]['json']['variables']['offset'] for call in client.calls], [0, 100])
        for method, url, args in client.calls:
            self.assertEqual((method, url), ('POST', SPOTIFY_QUERY_URL))
            self.assertFalse(args['allow_redirects'])
            self.assertEqual(args['json']['operationName'], 'fetchPlaylist')
        public = result(link, value['name'], value['records'], value['total'])
        self.assertNotIn(TOKEN, json.dumps(public))

    async def test_spotify_revision_change_repeated_page_and_http200_errors_are_partial(self):
        service = PlaylistLinks(); link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        repeated = page(100); repeated['data']['playlistV2']['content']['items'] = page(0)['data']['playlistV2']['content']['items']
        for second in [page(100, revision='changed'), repeated, {'errors': [{'message': TOKEN}]}, page(100, total=201), page(0)]:
            with self.subTest(second=list(second)):
                value = await service._spotify_pages(Client([Response(page(0)), Response(second)]), link, session(), {'requests': 0, 'bytes': 0})
                self.assertTrue(value['partial'])
                self.assertEqual(len(value['records']), 100)
                self.assertNotIn(TOKEN, json.dumps(value))

    async def test_spotify_api_redirect_never_forwards_bearer_and_nonanonymous_expired_session_unused(self):
        service = PlaylistLinks(); link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        client = Client([Response(status=302, headers={'Location': f'https://open.spotify.com/playlist/{SPOTIFY}'})])
        self.assertIsNone(await service._spotify_pages(client, link, session(), {'requests': 0, 'bytes': 0}))
        self.assertEqual(len(client.calls), 1)
        for updates in [{'isAnonymous': False}, {'accessTokenExpirationTimestampMs': 0}, {'accessToken': TOKEN + '\nattack'}, {'accessTokenExpirationTimestampMs': True}]:
            client = Client([])
            self.assertIsNone(await service._spotify_pages(client, link, session(**updates), {'requests': 0, 'bytes': 0}))
            self.assertEqual(client.calls, [])

    async def test_spotify_five_page_limit_is_explicit_partial_for_large_playlist(self):
        service = PlaylistLinks(); link = normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}')
        client = Client([Response(page(n, total=900)) for n in range(0, 500, 100)])
        value = await service._spotify_pages(client, link, session(), {'requests': 0, 'bytes': 0})
        self.assertEqual(len(value['records']), 500)
        self.assertTrue(value['partial'])
        parsed = result(link, value['name'], value['records'], value['total'], force_partial=value['partial'])['playlists'][0]
        self.assertEqual(parsed['source']['missing_tracks'], 400)
        self.assertTrue(parsed['source']['requires_acknowledgement'])

    async def test_concurrent_owner_global_limit_and_shutdown_cleanup(self):
        class Held(PlaylistLinks):
            async def _preview(self, link, client):
                await event.wait()
                return {'ok': True}
        event = asyncio.Event(); service = Held(); url = f'https://open.spotify.com/playlist/{SPOTIFY}'
        first = asyncio.create_task(service.preview(42, url)); second = asyncio.create_task(service.preview(43, url)); await asyncio.sleep(0)
        for owner in [42, 44]:
            with self.subTest(owner=owner), self.assertRaises(PlayerError) as error: await service.preview(owner, url)
            self.assertEqual(error.exception.status, 429)
        event.set(); await asyncio.gather(first, second)
        self.assertEqual(service.active, set())
        event.clear(); third = asyncio.create_task(service.preview(42, url)); await asyncio.sleep(0)
        await service.close()
        with self.assertRaises(asyncio.CancelledError): await third
        self.assertEqual(service.active, set())


class LinkApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import test_player as fixtures
        self.fixtures = fixtures
        await fixtures.ApiTests.asyncSetUp(self)
        self.links = self.client.server.app[fixtures.STATE]['playlist_links']

    async def asyncTearDown(self): await self.fixtures.ApiTests.asyncTearDown(self)

    async def login(self, user=42): return await self.fixtures.ApiTests.login(self, user)

    async def test_authenticated_link_preview_uses_owner_and_has_no_persistence(self):
        payload = result(normalize_link(f'https://open.spotify.com/playlist/{SPOTIFY}'), 'Link list', [{'title': 'Song', 'artist': 'Band'}], 1)
        before = self.store.tracks(42)
        with patch.object(self.links, 'preview', new=AsyncMock(return_value=payload)) as provider:
            response = await self.client.post('/api/transfer/link', json={'url': f'https://open.spotify.com/playlist/{SPOTIFY}'}, headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertTrue((await response.json())['playlists'][0]['source']['complete'])
            self.assertEqual(provider.await_args.args[0], 42)
        self.assertEqual(self.store.tracks(42), before)
        self.assertEqual(self.store.playlists(42), [])
        self.assertEqual(self.store.stats(42, 'all')['total_seconds'], 0)

    async def test_link_route_retains_session_csrf_origin_json_validation(self):
        for headers, status in [({}, 403), ({'Origin': self.fixtures.ORIGIN}, 401), ({'Origin': self.fixtures.ORIGIN, 'Cookie': self.headers['Cookie']}, 403), ({**self.headers, 'Origin': 'https://foreign.test'}, 403)]:
            with self.subTest(headers=list(headers)):
                response = await self.client.post('/api/transfer/link', json={'url': 'https://127.0.0.1/private'}, headers=headers)
                self.assertEqual(response.status, status)
        for value in [None, 4, 'https://127.0.0.1/private', 'https://open.spotify.com/track/' + SPOTIFY]:
            response = await self.client.post('/api/transfer/link', json={'url': value}, headers=self.headers)
            self.assertEqual(response.status, 400)
