import asyncio
import fcntl
import json
import os
import signal
import sys
import tempfile
import time
import unittest
from pathlib import Path
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import bot
from player.catalog import EXTRACT_LOCK, CatalogService, ProcessProvider, TelegramUploader, UnsupportedTrack, normalized_url, worker
from player.media import MAX_MEDIA_BYTES
from player.store import PlayerError, Store


URL = 'https://www.youtube.com/watch?v=abcdefghijk'
OTHER = 'https://www.youtube.com/watch?v=lmnopqrstuv'


class Provider:
    def __init__(self):
        self.downloads = []
        self.directories = []
        self.block = None
        self.fail = False
        self.size = 1024
        self.active = 0
        self.maximum = 0

    async def search(self, query):
        return [{'url': URL, 'title': 'Artist — Full song title', 'duration_seconds': 180}]

    async def download(self, url, directory, fast=False):
        self.downloads.append(url)
        self.fast = fast
        self.directories.append(directory)
        self.active += 1
        self.maximum = max(self.maximum, self.active)
        try:
            if self.block:
                await self.block.wait()
            if self.fail:
                raise RuntimeError('secret-token-bearing-service-error')
            path = directory / 'audio.mp3'
            with path.open('wb') as stream:
                stream.truncate(self.size)
            return path, 'Artist', 'Song', None
        finally:
            self.active -= 1


class Uploader:
    def __init__(self):
        self.calls = []

    async def upload(self, user_id, url, path, artist, title, cover):
        self.calls.append((user_id, url, path.read_bytes(), artist, title))
        return {'audio_file_id': 'PRIVATE_TELEGRAM_FILE_ID', 'message_id': 123, 'message_thread_id': 456}


class CatalogTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / 'data.sqlite'
        self.store = Store(self.db)
        self.provider, self.uploader = Provider(), Uploader()
        self.service = CatalogService(self.db, 'FAKE', store=self.store, provider=self.provider, uploader=self.uploader)

    async def asyncTearDown(self):
        await self.service.close()
        self.temp.cleanup()

    async def finish(self, snapshot):
        await self.service.jobs[snapshot['id']]['task']
        return await self.service.status(42, snapshot['id'])

    async def test_import_records_private_library_and_does_not_expose_file_ids(self):
        job = await self.service.add(42, URL)
        self.assertEqual(job['status'], 'queued')
        final = await self.finish(job)
        self.assertEqual(final['status'], 'done')
        self.assertEqual(final['track_id'], 'abcdefghijk')
        self.assertNotIn('PRIVATE_TELEGRAM', json.dumps(final))
        self.assertEqual(self.store.tracks(42)[0]['audio_file_id'], 'PRIVATE_TELEGRAM_FILE_ID')
        self.assertEqual(self.store.tracks(99), [])
        self.assertEqual(self.uploader.calls[0][0], 42)
        self.assertTrue(all(not p.exists() for p in self.provider.directories))
        with self.assertRaises(PlayerError) as error:
            await self.service.status(99, job['id'])
        self.assertEqual(error.exception.status, 404)

    async def test_fast_mode_reaches_provider(self):
        for url, fast in ((URL, True), (OTHER, False)):
            await self.finish(await self.service.add(42, url, fast=fast))
            self.assertIs(self.provider.fast, fast)

    async def test_duplicates_by_video_and_actual_song_key_do_not_upload_again(self):
        bot.record_sent_track(42, URL, 'Artist', 'Song', self.db, file_id='existing')
        first = await self.service.add(42, URL)
        self.assertEqual(first['status'], 'done')
        self.assertEqual(self.provider.downloads, [])
        second = await self.finish(await self.service.add(42, OTHER))
        self.assertEqual(second['track_id'], 'abcdefghijk')
        self.assertEqual(self.uploader.calls, [])
        self.assertEqual(len(self.store.tracks(42)), 1)
        # Another account has independent ownership and can import the same source.
        job = await self.service.add(99, URL)
        await self.service.jobs[job['id']]['task']
        self.assertEqual(len(self.store.tracks(99)), 1)

    async def test_failure_is_sanitized_and_retry_works(self):
        self.provider.fail = True
        final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['status'], 'error')
        self.assertNotIn('secret-token', json.dumps(final))
        self.assertEqual(self.store.tracks(42), [])
        self.provider.fail = False
        self.assertEqual((await self.finish(await self.service.add(42, URL)))['status'], 'done')

    async def test_file_limit_prevents_upload_and_file_escape_is_rejected(self):
        self.provider.size = MAX_MEDIA_BYTES + 1
        final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['error']['code'], 'unsupported_track')
        self.assertEqual(self.uploader.calls, [])
        outside = Path(self.temp.name) / 'outside.mp3'
        outside.write_bytes(b'private')
        self.provider.download = AsyncMock(return_value=(outside, 'A', 'B', None))
        final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['error']['code'], 'unsupported_track')
        self.assertEqual(self.uploader.calls, [])

    async def test_one_user_queues_many_songs_two_at_a_time(self):
        self.provider.block = asyncio.Event()
        urls = [f'https://www.youtube.com/watch?v=video{number:06d}' for number in range(5)]
        original = self.provider.download

        async def download(url, directory, fast=False):
            path, artist, _, cover = await original(url, directory)
            return path, artist, f'Song {url[-1]}', cover

        self.provider.download = download
        jobs = [await self.service.add(42, url) for url in urls]
        self.assertEqual(len({job['id'] for job in jobs}), 5)
        self.assertEqual((await self.service.add(42, urls[4]))['id'], jobs[4]['id'])
        self.provider.block.set()
        await asyncio.gather(*(job['task'] for job in self.service.jobs.values()))
        self.assertEqual([(await self.service.status(42, job['id']))['status'] for job in jobs], ['done'] * 5)
        self.assertEqual(self.provider.maximum, 2)
        self.assertEqual(len(self.store.tracks(42)), 5)
        self.assertEqual(self.service.active[42], {})

    async def test_two_workers_same_user_dedup_and_bounded_queue(self):
        self.provider.block = asyncio.Event()
        self.service.max_jobs = 2
        first = await self.service.add(42, URL)
        for _ in range(20):
            if self.provider.downloads:
                break
            await asyncio.sleep(.005)
        same = await self.service.add(42, URL)
        self.assertEqual(first['id'], same['id'])
        with patch('player.catalog.MAX_USER_JOBS', 1), self.assertRaises(PlayerError) as error:
            await self.service.add(42, OTHER)
        self.assertEqual((error.exception.status, error.exception.code), (429, 'import_queue_full'))
        second = await self.service.add(99, OTHER)
        with self.assertRaises(PlayerError) as error:
            await self.service.add(100, OTHER)
        self.assertEqual(error.exception.status, 429)
        for _ in range(200):  # Both workers must be downloading before the first one is released.
            if self.provider.active == 2:
                break
            await asyncio.sleep(.005)
        self.provider.block.set()
        await asyncio.gather(*(job['task'] for job in self.service.jobs.values()))
        self.assertEqual((await self.service.status(99, second['id']))['status'], 'done')
        self.assertEqual(self.provider.maximum, 2)
        # Terminal jobs are evicted, keeping the total bounded.
        await self.service.add(100, URL)
        self.assertLessEqual(len(self.service.jobs), 2)

    async def test_shutdown_cancels_worker_and_removes_temporary_audio(self):
        self.provider.block = asyncio.Event()
        first = await self.service.add(42, URL)
        for _ in range(20):
            if self.provider.downloads:
                break
            await asyncio.sleep(.005)
        await self.service.close()
        self.assertEqual((await self.service.status(42, first['id']))['error']['code'], 'import_interrupted')
        self.assertEqual(self.provider.active, 0)
        self.assertTrue(all(not p.exists() for p in self.provider.directories))
        with self.assertRaises(PlayerError):
            await self.service.add(42, URL)

    async def test_download_timeout_releases_slot_and_removes_tempfiles(self):
        self.provider.block = asyncio.Event()
        self.service.download_timeout = .02
        final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['status'], 'error')
        self.assertEqual(self.provider.active, 0)
        self.assertTrue(all(not p.exists() for p in self.provider.directories))
        self.provider.block.set()
        self.assertEqual((await self.finish(await self.service.add(42, URL)))['status'], 'done')

    async def test_search_normalization_bounds_and_ownership(self):
        bot.record_sent_track(42, URL, 'Artist', 'Song', self.db, file_id='existing')
        self.assertTrue((await self.service.search(42, 'Artist'))[0]['in_library'])
        self.assertFalse((await self.service.search(99, 'Artist'))[0]['in_library'])
        for query in ['', 'x', 'x' * 151, None]:
            with self.assertRaises(PlayerError):
                await self.service.search(42, query)
        for url in ['http://127.0.0.1/private', 'https://youtube.com.evil/watch?v=abcdefghijk',
                    'https://user:pass@youtube.com/watch?v=abcdefghijk', 'file:///etc/passwd']:
            with self.assertRaises(PlayerError):
                await self.service.add(42, url)
        self.assertEqual(normalized_url('https://youtu.be/abcdefghijk?t=10'), URL)

    async def test_search_marks_same_song_saved_from_another_video(self):
        bot.record_sent_track(42, URL, 'Artist', 'Song', self.db, file_id='existing')
        self.provider.search = AsyncMock(return_value=[
            {'url': OTHER, 'title': 'Song', 'artist': 'Artist', 'duration_seconds': 180}])
        owner = (await self.service.search(42, 'Artist'))[0]
        self.assertEqual((owner['id'], owner['in_library']), ('abcdefghijk', True))
        stranger = (await self.service.search(99, 'Artist'))[0]
        self.assertEqual((stranger['id'], stranger['in_library']), ('lmnopqrstuv', False))

    async def test_provider_survives_failure_of_one_source(self):
        provider = ProcessProvider()
        song = {'url': URL, 'title': 'Song', 'artist': 'Artist', 'duration_seconds': 180}
        video = (OTHER, 'Artist - Other', 'artist|other', 200)
        with patch('player.catalog.search_songs', AsyncMock(return_value=[song])), \
                patch('player.catalog.bot.search_youtube', return_value=[video]):
            self.assertEqual([r['url'] for r in await provider.search('Artist')], [URL, OTHER])
        with patch('player.catalog.search_songs', AsyncMock(side_effect=OSError)), \
                patch('player.catalog.bot.search_youtube', return_value=[video]):
            self.assertEqual([r['url'] for r in await provider.search('Artist')], [OTHER])
        with patch('player.catalog.search_songs', AsyncMock(return_value=[song])), \
                patch('player.catalog.bot.search_youtube', side_effect=OSError):
            self.assertEqual([r['url'] for r in await provider.search('Artist')], [URL])
        with patch('player.catalog.search_songs', AsyncMock(side_effect=OSError)), \
                patch('player.catalog.bot.search_youtube', side_effect=OSError):
            with self.assertRaises(PlayerError) as error:
                await provider.search('Artist')
            self.assertEqual(error.exception.code, 'search_unavailable')

    async def test_search_concurrency_and_close_cancellation(self):
        gate = asyncio.Event()
        async def search(query):
            await gate.wait()
            return []
        self.provider.search = search
        first = asyncio.create_task(self.service.search(42, 'Artist'))
        second = asyncio.create_task(self.service.search(99, 'Artist'))
        await asyncio.sleep(.01)
        for owner in [42, 100]:
            with self.assertRaises(PlayerError) as error:
                await self.service.search(owner, 'Artist')
            self.assertEqual(error.exception.status, 429)
        await self.service.close()
        self.assertTrue(first.cancelled())
        self.assertTrue(second.cancelled())


    async def test_two_services_share_delivery_guard_and_actual_song_deduplication(self):
        started, release = asyncio.Event(), asyncio.Event()
        uploader = self.uploader
        original_upload = uploader.upload
        async def upload(*args):
            started.set()
            await release.wait()
            return await original_upload(*args)
        uploader.upload = upload
        other = CatalogService(self.db, 'FAKE', provider=Provider(), uploader=uploader)
        try:
            first = await self.service.add(42, URL)
            await asyncio.wait_for(started.wait(), 1)
            second = await other.add(42, OTHER)
            await asyncio.sleep(.1)
            # The second service must not reach Telegram while the first owns the delivery.
            self.assertEqual(uploader.calls, [])
            release.set()
            await asyncio.gather(self.service.jobs[first['id']]['task'], other.jobs[second['id']]['task'])
            self.assertEqual(len(uploader.calls), 1)
            self.assertEqual((await other.status(42, second['id']))['track_id'], 'abcdefghijk')
            self.assertEqual(len(self.store.tracks(42)), 1)
        finally:
            release.set()
            await other.close()

    async def test_deleted_topic_is_recreated_for_upload(self):
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO artist_topics VALUES (42,'__misc__',100)")
        threads, durations = [], []

        async def send_audio(**payload):
            threads.append(payload['message_thread_id'])
            durations.append(payload['duration'])
            if threads[-1] == 100:
                raise bot.BadRequest('Message thread not found')
            return SimpleNamespace(message_id=123, audio=SimpleNamespace(file_id='new_file'))

        client = AsyncMock()
        client.__aenter__.return_value = client
        client.__aexit__.return_value = False
        client.get_me.return_value = SimpleNamespace(has_topics_enabled=True)
        client.create_forum_topic.return_value = SimpleNamespace(message_thread_id=500)
        client.send_audio = send_audio
        self.service.uploader = TelegramUploader('FAKE', self.db)
        with patch('player.catalog.Bot', return_value=client), patch.object(bot, 'audio_duration', return_value=187):
            final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['status'], 'done')
        self.assertEqual(threads, [100, 500])
        self.assertEqual(durations, [187, 187])

    async def test_default_delivery_preserves_artist_topics_and_promotes_fifth_track(self):
        for index in range(4):
            bot.record_sent_track(42, f'https://www.youtube.com/watch?v=source{index:05d}',
                                  'Artist', f'Song {index}', self.db, file_id=f'old{index}',
                                  message_id=index + 1, message_thread_id=100)
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO artist_topics VALUES (42,'__misc__',100)")
        clients = []
        class Client:
            def __init__(self, token):
                self.calls = []
                clients.append(self)
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                pass
            async def get_me(self):
                return SimpleNamespace(has_topics_enabled=True)
            async def create_forum_topic(self, **payload):
                self.calls.append(('topic', payload))
                return SimpleNamespace(message_thread_id=500)
            async def send_audio(self, **payload):
                self.calls.append(('audio', {k: v for k, v in payload.items() if k != 'audio'}))
                return SimpleNamespace(message_id=123, audio=SimpleNamespace(file_id='new_file'))
            async def copy_message(self, **payload):
                self.calls.append(('copy', payload))
                return SimpleNamespace(message_id=1000 + payload['message_id'])
            async def delete_message(self, **payload):
                self.calls.append(('delete', payload))
        self.service.uploader = TelegramUploader('FAKE', self.db)
        with patch('player.catalog.Bot', Client):
            final = await self.finish(await self.service.add(42, URL))
        self.assertEqual(final['status'], 'done')
        audio = next(payload for client in clients for action, payload in client.calls if action == 'audio')
        self.assertEqual(audio['chat_id'], 42)
        self.assertEqual(audio['message_thread_id'], 500)
        with closing(self.store.connect()) as db, db:
            threads = {row[0] for row in db.execute('SELECT message_thread_id FROM sent_tracks WHERE chat_id=42')}
        self.assertEqual(threads, {500})
        self.assertEqual(sum(action == 'copy' for client in clients for action, _ in client.calls), 4)


class ProviderTests(unittest.IsolatedAsyncioTestCase):
    async def test_process_timeout_kills_owned_process_group(self):
        original = asyncio.create_subprocess_exec
        created = []
        async def create(*args, **kwargs):
            process = await original(sys.executable, '-c', 'import time;time.sleep(30)', **kwargs)
            created.append(process)
            return process
        started = time.monotonic()
        with patch('player.catalog.asyncio.create_subprocess_exec', side_effect=create), patch('player.catalog.os.killpg', wraps=os.killpg) as kill:
            with self.assertRaises(asyncio.TimeoutError):
                await ProcessProvider()._run('search', {'query': 'Artist'}, .05)
        self.assertLess(time.monotonic() - started, 2)
        kill.assert_called_once_with(created[0].pid, signal.SIGKILL)
        self.assertEqual(created[0].returncode, -signal.SIGKILL)

    async def test_worker_download_extracts_once_and_rejects_long_or_live_sources(self):
        def locked():
            with EXTRACT_LOCK.open('w') as other:
                try:
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return True
            return False

        def downloader(info, calls):
            def process(preview, download):
                self.assertFalse(locked())
                calls.append('download')
                (Path(directory) / 'song.mp3').write_bytes(b'audio')
                return preview

            def extract(url, download):
                self.assertTrue(locked())
                calls.append('extract')
                return info

            manager = unittest.mock.MagicMock()
            manager.__enter__.return_value = SimpleNamespace(extract_info=extract, process_ie_result=process)
            return unittest.mock.Mock(return_value=manager)

        base = {'title': 'Song', 'artist': 'Artist', 'duration': 180}
        with patch('player.catalog.bot.youtube_cover', return_value=None), patch('player.catalog.bot.tag_mp3'):
            with tempfile.TemporaryDirectory() as directory:
                calls, factory = [], None
                factory = downloader(base, calls)
                with patch('player.catalog.bot.YoutubeDL', factory):
                    result = worker('download', {'url': URL, 'directory': directory})
                self.assertEqual((result['file'], result['title']), ('song.mp3', 'Song'))
                self.assertEqual(calls, ['extract', 'download'])
                with patch('player.catalog.bot.YoutubeDL', factory):
                    worker('download', {'url': URL, 'directory': directory, 'fast': True})
                self.assertEqual(factory.call_args.args[0]['postprocessors'][0]['preferredcodec'], 'm4a>m4a/mp3')
            for bad in ({'duration': 1201}, {'duration': None}, {'is_live': True}):
                with self.subTest(bad=bad), tempfile.TemporaryDirectory() as directory:
                    calls = []
                    with patch('player.catalog.bot.YoutubeDL', downloader({**base, **bad}, calls)), self.assertRaises(UnsupportedTrack):
                        worker('download', {'url': URL, 'directory': directory})
                    self.assertEqual(calls, ['extract'])
                    self.assertFalse(locked())

    async def test_search_prepares_one_worker_that_the_next_download_reuses(self):
        code = "import sys,json; print(json.dumps({'file': 'a.mp3', 'title': json.load(sys.stdin)['url']}))"
        original, created = asyncio.create_subprocess_exec, []

        async def create(*args, **kwargs):
            created.append(await original(sys.executable, '-c', code, **kwargs))
            return created[-1]

        provider = ProcessProvider()
        with patch('player.catalog.asyncio.create_subprocess_exec', side_effect=create):
            provider.warm()
            provider.warm()
            result = await provider.download(URL, Path('/unused'))
            self.assertEqual(result[2], URL)
            self.assertEqual(len(created), 1)
            await provider.download(OTHER, Path('/unused'))
            self.assertEqual(len(created), 2)
            provider.warm()
            await provider.close()
            self.assertEqual(created[2].returncode, -signal.SIGKILL)
            self.assertIsNone(provider.expiry)


if __name__ == '__main__':
    unittest.main()
