import asyncio
import hashlib
import hmac
import json
import sqlite3
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

from aiohttp.test_utils import TestClient, TestServer

import bot
from player.auth import public_origin, verify_init_data
from player.media import MediaCache
from player.server import COOKIE, STATE, Config, create_app
from player.store import PlayerError, Store


TOKEN = "123456:TEST_NOT_A_REAL_TOKEN"
ORIGIN = "https://music.example.test"


class Clock:
    def __init__(self, now=1_800_000_000.0):
        self.now = now

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def signed_data(user_id=42, now=1_800_000_000):
    fields = {"auth_date": str(int(now)), "query_id": "test_query", "user": json.dumps({"id": user_id, "first_name": "Music"})}
    secret = hmac.new(b"WebAppData", TOKEN.encode(), hashlib.sha256).digest()
    fields["hash"] = hmac.new(secret, "\n".join(f"{key}={fields[key]}" for key in sorted(fields)).encode(), hashlib.sha256).hexdigest()
    return urlencode(fields)


class AuthTests(unittest.TestCase):
    def test_signature_freshness_duplicates_and_public_url(self):
        self.assertEqual(verify_init_data(signed_data(), TOKEN, now=1_800_000_000)["id"], 42)
        for value in (signed_data().replace("Music", "Other"), signed_data() + "&auth_date=1800000000",
                      signed_data(now=1_799_996_399), signed_data(now=1_800_000_031), "user=bad"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                verify_init_data(value, TOKEN, now=1_800_000_000)
        with self.assertRaises(ValueError):
            verify_init_data(signed_data(), "other-token", now=1_800_000_000)
        self.assertEqual(public_origin(ORIGIN + "/"), ORIGIN)
        for value in ("http://music.test", "https://user:pass@music.test", ORIGIN + "/app", ORIGIN + "?token=x"):
            with self.assertRaises(ValueError):
                public_origin(value)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "history.sqlite3"
        self.clock = Clock()
        self.store = Store(self.path, self.clock)
        self.track = {"id": "video000071", "artist": "Main artist", "title": "Song"}

    def start(self, user=42, duration=None):
        return self.store.start(user, self.track, duration)["playback_id"]

    def event(self, playback, seq, event, position, user=42):
        return self.store.event(user, {"playback_id": playback, "seq": seq, "event": event, "position": position})

    def test_only_continuous_progress_counts_pause_buffer_seek_and_start_do_not(self):
        playback = self.start()
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 0)
        self.event(playback, 1, "playing", 0)
        self.clock.advance(5)
        self.assertEqual(self.event(playback, 2, "progress", 5)["credited_seconds"], 5)
        self.clock.advance(1)
        self.event(playback, 3, "pause", 6)
        self.clock.advance(100)
        self.event(playback, 4, "progress", 106)
        self.event(playback, 5, "seek", 200)
        self.event(playback, 6, "playing", 200)
        self.clock.advance(5)
        self.event(playback, 7, "progress", 205)
        self.event(playback, 8, "buffering", 205)
        self.clock.advance(10)
        self.event(playback, 9, "progress", 210)
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 10)
        self.assertEqual(self.store.stats(43, "all")["total_seconds"], 0)

    def test_sequences_are_idempotent_and_untrusted_jumps_server_gaps_and_duration_bounded(self):
        playback = self.start(duration=12)
        self.event(playback, 1, "playing", 0)
        self.clock.advance(5)
        ack = self.event(playback, 2, "progress", 5)
        self.assertEqual(self.event(playback, 2, "progress", 5), ack)
        for seq, pos in ((2, 6), (4, 10)):
            with self.assertRaises(PlayerError):
                self.event(playback, seq, "progress", pos)
        self.clock.advance(1)
        self.assertEqual(self.event(playback, 3, "progress", 1000)["credited_seconds"], 0)
        self.event(playback, 4, "playing", 5)
        self.clock.advance(21)
        self.assertEqual(self.event(playback, 5, "progress", 12)["credited_seconds"], 0)
        self.event(playback, 6, "playing", 10)
        self.clock.advance(5)
        self.assertEqual(self.event(playback, 7, "progress", 15)["credited_seconds"], 2)
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 7)

    def test_two_tabs_cannot_count_same_users_time_and_foreign_playback_rejected(self):
        first = self.start()
        self.event(first, 1, "playing", 0)
        second = self.start()
        self.clock.advance(5)
        with self.assertRaises(PlayerError) as error:
            self.event(first, 2, "progress", 5)
        self.assertEqual(error.exception.code, "inactive_playback")
        with self.assertRaises(PlayerError):
            self.event(second, 1, "playing", 0, user=43)
        self.event(second, 1, "playing", 0)
        self.clock.advance(5)
        self.event(second, 2, "progress", 5)
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 5)

    def test_daily_local_split_periods_snapshots_and_restart_persistence(self):
        self.clock.now = datetime(2026, 11, 29, 18, 59, 58, tzinfo=timezone.utc).timestamp()
        playback = self.start()
        self.event(playback, 1, "playing", 0)
        self.clock.advance(5)
        self.event(playback, 2, "progress", 5)
        with closing(self.store.connect()) as db:
            rows = db.execute("SELECT day,seconds,artist,title FROM player_daily ORDER BY day").fetchall()
        self.assertEqual([tuple(row) for row in rows], [("2026-11-29", 2, "Main artist", "Song"), ("2026-11-30", 3, "Main artist", "Song")])
        restarted = Store(self.path, self.clock)
        self.assertEqual(restarted.stats(42, "7d")["total_seconds"], 5)
        self.clock.advance(31 * 86400)
        self.assertEqual(restarted.stats(42, "30d")["total_seconds"], 0)
        self.assertEqual(restarted.stats(42, "all")["artists"], [{"artist": "Main artist", "seconds": 5}])

    def test_period_starts_at_local_midnight(self):
        # 20:00 UTC on the 29th is already the 30th in Kazakhstan.
        self.clock.now = datetime(2026, 11, 29, 20, 0, tzinfo=timezone.utc).timestamp()
        playback = self.start()
        self.event(playback, 1, "playing", 0)
        self.clock.advance(5)
        self.event(playback, 2, "progress", 5)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT day FROM player_daily").fetchone()[0], "2026-11-30")
        self.clock.now = datetime(2026, 12, 6, 18, 59, tzinfo=timezone.utc).timestamp()
        self.assertEqual(self.store.stats(42, "7d")["total_seconds"], 5)
        self.clock.advance(120)
        self.assertEqual(self.store.stats(42, "7d")["total_seconds"], 0)

    def test_old_history_additive_migration_preserves_existing_download_rows(self):
        old = Path(self.directory.name) / "old.sqlite3"
        with closing(sqlite3.connect(old)) as db, db:
            db.execute("CREATE TABLE sent_tracks(chat_id INTEGER, video_id TEXT, song_key TEXT, sent_at TEXT, PRIMARY KEY(chat_id,video_id))")
            db.execute("INSERT INTO sent_tracks VALUES(42,'video000071','artist|song','2020-01-01')")
            db.execute("CREATE TABLE favorite_copies(chat_id INTEGER,source_message_id INTEGER,favorite_message_id INTEGER,pending_delete INTEGER DEFAULT 0,PRIMARY KEY(chat_id,source_message_id))")
            db.execute("INSERT INTO favorite_copies VALUES(42,701,801,0)")
            db.execute("INSERT INTO favorite_copies VALUES(42,702,802,1)")
        migrated = Store(old, self.clock)
        with closing(migrated.connect()) as db:
            row = db.execute("SELECT chat_id,video_id,song_key,sent_at FROM sent_tracks").fetchone()
        self.assertEqual(tuple(row), (42, "video000071", "artist|song", "2020-01-01"))
        with closing(migrated.connect()) as db:
            self.assertEqual(tuple(db.execute("SELECT favorite_message_id,delete_started FROM favorite_copies").fetchone()), (801, 0))
            self.assertEqual([row[0] for row in db.execute("SELECT desired_favorite FROM favorite_copies")], [None, None])
            self.assertTrue(bot.favorite_intent(db, 42, 701))
            self.assertFalse(bot.favorite_intent(db, 42, 702))
        self.assertEqual(migrated.stats(42, "all")["total_seconds"], 0)


class FakeDownloader:
    def __init__(self, content=b"0123456789" * 100):
        self.content, self.calls, self.error = content, 0, None

    async def download(self, file_id, path):
        self.calls += 1
        await asyncio.sleep(0)
        if self.error:
            raise self.error
        path.write_bytes(self.content)


class FakeCatalog:
    def __init__(self):
        self.calls = []
        self.closed = False

    async def search(self, user_id, query):
        self.calls.append(("search", user_id, query))
        return [{"id": "video000073", "title": "New song", "artist": "Artist", "duration_seconds": 180,
                 "in_library": False, "url": "https://www.youtube.com/watch?v=video000073"}]

    async def add(self, user_id, url, *, fast=False):
        self.calls.append(("add", user_id, url))
        return {"id": "test-job", "status": "queued", "message": "В очереди"}

    async def status(self, user_id, job_id):
        self.calls.append(("status", user_id, job_id))
        if user_id != 42 or job_id != "test-job":
            raise PlayerError(404, "not_found", "Загрузка не найдена.")
        return {"id": job_id, "status": "done", "message": "Готово", "track_id": "video000073"}

    async def close(self):
        self.closed = True


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.clock = Clock()
        self.store = Store(root / "history.sqlite3", self.clock)
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000071", "Artist", "Song", self.store.path, file_id="server-only-file-id", message_id=701)
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000072", "Artist", "Video only", self.store.path, file_id="video", media_type="mp4")
        self.downloader = FakeDownloader()
        config = Config(TOKEN, ORIGIN, self.store.path, root / "cache")
        self.catalog = FakeCatalog()
        self.app = create_app(config, store=self.store, downloader=self.downloader, catalog=self.catalog)
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.headers = await self.login()

    async def asyncTearDown(self):
        await self.client.close()
        self.assertTrue(self.catalog.closed)
        self.directory.cleanup()

    async def login(self, user=42):
        response = await self.client.post("/api/auth", json={"initData": signed_data(user, self.clock())}, headers={"Origin": ORIGIN})
        self.assertEqual(response.status, 200)
        data = await response.json()
        cookie = response.cookies[COOKIE]
        self.assertTrue(cookie["httponly"] and cookie["secure"])
        return {"Origin": ORIGIN, "X-CSRF-Token": data["csrf"], "Cookie": f"{COOKIE}={cookie.value}"}

    async def test_active_session_is_extended_and_idle_session_expires(self):
        response = await self.client.get("/api/library", headers=self.headers)
        self.assertNotIn(COOKIE, response.cookies)
        for _ in range(4):
            self.clock.now += 7 * 3600
            response = await self.client.get("/api/library", headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertIn(COOKIE, response.cookies)
        self.clock.now += 13 * 3600
        self.assertEqual((await self.client.get("/api/library", headers=self.headers)).status, 401)

    async def test_static_files_revalidate_without_a_new_download(self):
        response = await self.client.get("/static/app.js")
        self.assertEqual(response.headers["Cache-Control"], "no-cache")
        response = await self.client.get("/static/app.js", headers={"If-None-Match": response.headers["ETag"]})
        self.assertEqual(response.status, 304)

    async def test_playlist_with_vanished_track_can_be_edited(self):
        playlist = self.store.create_playlist(42, "Old")
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO player_playlist_items VALUES (?,'vanished001',0)", (playlist["id"],))
        self.store.update_playlist(42, playlist["id"], {"name": "New"})
        self.store.update_playlist(42, playlist["id"], {"track_ids": ["vanished001", "video000071"]})
        with self.assertRaises(PlayerError):
            self.store.update_playlist(42, playlist["id"], {"track_ids": ["foreign0001"]})

    async def test_lyrics_are_owned_loaded_once_and_not_saved_after_a_failure(self):
        calls, answers = [], [PlayerError(502, "lyrics_unavailable", "Нет ответа."), ([{"time": 1.5, "text": "one"}], True)]

        class Provider:
            async def find(self, *args):
                calls.append(args)
                answer = answers.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return answer

        self.app[STATE]["lyrics"] = Provider()
        path = "/api/lyrics/video000071"
        self.assertEqual((await self.client.get(path)).status, 401)
        with patch.object(self.app[STATE]["cache"], "duration", return_value=214.0):
            self.assertEqual((await self.client.get(path, headers=self.headers)).status, 502)
            for _ in range(2):
                response = await self.client.get(path, headers=self.headers)
                self.assertEqual(await response.json(), {"lines": [{"time": 1.5, "text": "one"}], "synced": True})
        self.assertEqual(calls, [("Artist", "Song", 214.0)] * 2)
        stranger = await self.login(43)
        self.assertEqual((await self.client.get(path, headers=stranger)).status, 404)

    async def test_audio_lookup_is_owned_and_does_not_build_the_library(self):
        with patch.object(self.store, "tracks", side_effect=AssertionError("whole library")):
            self.assertEqual(self.store.audio_file_id(42, "video000071"), self.audio_id("video000071"))
            for owner, track in ((43, "video000071"), (42, "missing0001")):
                with self.assertRaises(PlayerError) as error:
                    self.store.audio_file_id(owner, track)
                self.assertEqual(error.exception.status, 404)

    def audio_id(self, track_id):
        with closing(self.store.connect()) as db:
            return db.execute("SELECT audio_file_id FROM sent_tracks WHERE chat_id=42 AND video_id=?", (track_id,)).fetchone()[0]

    async def test_playlist_edits_keep_concurrent_changes(self):
        playlist = self.store.create_playlist(42, "Old")["id"]
        read = self.store.playlists

        def change_after_read(change):
            def playlists(user_id):
                result = read(user_id)
                with closing(self.store.connect()) as db, db:
                    db.execute(*change)
                return result
            return patch.object(self.store, "playlists", playlists)

        with change_after_read(("INSERT INTO player_playlist_items VALUES (?,'video000071',0)", (playlist,))):
            result = self.store.update_playlist(42, playlist, {"name": "New"})
        self.assertEqual(result, {"id": playlist, "name": "New", "track_ids": ["video000071"]})
        with change_after_read(("UPDATE player_playlists SET name='Newer' WHERE id=?", (playlist,))):
            self.store.update_playlist(42, playlist, {"track_ids": []})
        self.assertEqual(read(42), [{"id": playlist, "name": "Newer", "track_ids": []}])

    async def test_cached_song_does_not_wait_for_another_download(self):
        release = asyncio.Event()

        class Downloader:
            calls = 0

            async def download(self, file_id, target):
                Downloader.calls += 1
                if file_id == "slow":
                    await release.wait()
                target.write_bytes(b"audio")

        with tempfile.TemporaryDirectory() as directory:
            cache = MediaCache(Path(directory), Downloader())
            await cache.get("cached")
            slow = [asyncio.create_task(cache.get("slow")) for _ in range(2)]
            await asyncio.sleep(0)
            try:
                await asyncio.wait_for(cache.get("cached"), 1)
                await asyncio.wait_for(cache.get("other"), 1)
            finally:
                release.set()
            await asyncio.gather(*slow)
            self.assertEqual(Downloader.calls, 3)

    async def test_library_is_only_own_mp3_and_hides_file_ids_tokens_and_initial_stats_zero(self):
        response = await self.client.get("/api/library", headers=self.headers)
        data = await response.json()
        self.assertEqual([item["id"] for item in data["tracks"]], ["video000071"])
        self.assertEqual(data["tracks"][0]["artist"], "Artist")
        self.assertNotIn("audio_file_id", data["tracks"][0])
        self.assertNotIn(TOKEN, json.dumps(data))
        stats = await self.client.get("/api/stats?period=all", headers=self.headers)
        self.assertEqual((await stats.json())["total_seconds"], 0)
        other = await self.login(43)
        self.assertEqual((await (await self.client.get("/api/library", headers=other)).json())["tracks"], [])
        self.assertEqual((await self.client.get("/api/media/video000071", headers=other)).status, 404)

    async def test_cover_csp_only_allows_exact_youtube_image_host_across_response_types(self):
        for path, headers, status in (("/", {}, 200), ("/static/app.js", {}, 200),
                                      ("/api/library", self.headers, 200), ("/api/library", {}, 401),
                                      ("/api/media/video000071", self.headers, 200)):
            with self.subTest(path=path, status=status):
                response = await self.client.get(path, headers=headers)
                self.assertEqual(response.status, status)
                directives = dict(part.strip().split(" ", 1) for part in response.headers["Content-Security-Policy"].split(";") if part.strip())
                self.assertEqual(directives["img-src"].split(), ["'self'", "data:", "https://i.ytimg.com"])
                for directive in ("default-src", "connect-src", "media-src", "style-src"):
                    self.assertEqual(directives[directive], "'self'")
                self.assertEqual(directives["script-src"], "'self' https://telegram.org")
                self.assertEqual(directives["object-src"], "'none'")
                self.assertEqual(directives["base-uri"], "'none'")
                self.assertEqual(directives["frame-ancestors"], "'self' https://web.telegram.org https://*.telegram.org")
                self.assertEqual(response.headers["Referrer-Policy"], "no-referrer")
                self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
                await response.read()

    async def test_artist_topics_are_owned_actual_mappings_for_mp3_groups_only(self):
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000073", "Bad", "Bad topic", self.store.path, file_id="bad-file")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000074", "Negative", "Negative topic", self.store.path, file_id="negative-file")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000076", "Fraction", "Fraction topic", self.store.path, file_id="fraction-file")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000077", "Text", "Text topic", self.store.path, file_id="text-file")
        with closing(self.store.connect()) as db, db:
            db.execute("UPDATE sent_tracks SET artist='VideoOnly',song_key='videoonly|video' WHERE video_id='video000072'")
            db.executemany("INSERT INTO artist_topics VALUES (?,?,?)", [
                (42, "artist", 71), (42, "__misc__", 72), (42, "__favorites__", 73),
                (42, "videoonly", 74), (42, "orphan artist", 75), (42, "bad", 0),
                (42, "negative", -9), (42, "fraction", 1.5), (42, "text", "broken"), (43, "artist", 9999),
            ])
        response = await self.client.get("/api/library?user_id=43", headers=self.headers)
        self.assertEqual(response.status, 200)
        data = await response.json()
        self.assertEqual(data["artist_topics"], [{"artist": "Artist", "thread_id": 71}])
        self.assertTrue({topic["artist"] for topic in data["artist_topics"]} <= {track["artist"] for track in data["tracks"]})
        other = await self.login(43)
        self.assertEqual((await (await self.client.get("/api/library", headers=other)).json())["artist_topics"], [])
        bot.record_sent_track(43, "https://www.youtube.com/watch?v=video000075", "Artist", "Private song", self.store.path, file_id="private-file")
        self.assertEqual((await (await self.client.get("/api/library", headers=other)).json())["artist_topics"],
                         [{"artist": "Artist", "thread_id": 9999}])

    async def test_artist_topics_use_aliases_canonical_priority_and_survive_topic_rename(self):
        for video, artist, title in ((73, "Gruppa Skryptonite", "One"), (74, "Скриптонит", "Two"),
                                     (75, "Сёстры", "Высота (feat. Скриптонит)")):
            bot.record_sent_track(42, f"https://www.youtube.com/watch?v=video{video:06d}", artist, title,
                                  self.store.path, file_id=f"file-{video}")
        with closing(self.store.connect()) as db, db:
            db.executemany("INSERT INTO artist_topics VALUES (?,?,?)", [
                (42, "gruppa skryptonite", 88), (42, "группа скриптонит", 89),
                (42, "сёстры", 101), (42, "__misc__", 71),
            ])
        legacy = await (await self.client.get("/api/library", headers=self.headers)).json()
        self.assertEqual(legacy["artist_topics"], [{"artist": "Скриптонит", "thread_id": 88}])
        duet = next(track for track in legacy["tracks"] if track["id"] == "video000075")
        self.assertEqual((duet["artist"], duet["performer"]), ("Скриптонит", "Сёстры"))
        # Three songs still qualify: stored topic existence, not the creation threshold, is authoritative.
        self.assertEqual(sum(track["artist"] == "Скриптонит" for track in legacy["tracks"]), 3)
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO artist_topics VALUES (42,'скриптонит',99)")
        renamed_bot = SimpleNamespace(edit_forum_topic=AsyncMock(), delete_message=AsyncMock())
        update = SimpleNamespace(effective_chat=SimpleNamespace(id=42, type="private"),
                                 effective_user=SimpleNamespace(id=42),
                                 effective_message=SimpleNamespace(message_id=7000, message_thread_id=99,
                                                                   reply_text=AsyncMock(return_value=SimpleNamespace(message_id=7001))))
        original = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.rename_topic_command(update, SimpleNamespace(bot=renamed_bot, args=["Моя", "музыка"]))
        renamed_bot.edit_forum_topic.assert_awaited_once_with(chat_id=42, message_thread_id=99, name="Моя музыка")
        canonical = await (await self.client.get("/api/library", headers=self.headers)).json()
        self.assertEqual(canonical["artist_topics"], [{"artist": "Скриптонит", "thread_id": 99}])

    async def test_auth_csrf_origin_and_expired_session_required_for_all_private_routes(self):
        for path in ("/api/library", "/api/stats", "/api/media/video000071"):
            self.assertEqual((await self.client.get(path)).status, 401)
        self.assertEqual((await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers={"Origin": ORIGIN, "Cookie": self.headers["Cookie"]})).status, 403)
        wrong = {**self.headers, "Origin": "https://evil.test"}
        self.assertEqual((await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=wrong)).status, 403)
        self.assertEqual((await self.client.post("/api/auth", json={"initData": signed_data() + "&user=forged"}, headers={"Origin": ORIGIN})).status, 401)
        self.clock.advance(12 * 3600 + 1)
        self.assertEqual((await self.client.get("/api/library", headers=self.headers)).status, 401)

    async def test_same_user_second_window_reuses_shared_cookie_csrf_and_preserves_playback(self):
        response = await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=self.headers)
        playback = (await response.json())["playback_id"]
        await self.client.post("/api/playback/event", json={
            "playback_id": playback, "seq": 1, "event": "playing", "position": 0,
        }, headers=self.headers)
        second_auth = await self.client.post("/api/auth", json={"initData": signed_data(42, self.clock())},
                                             headers={"Origin": ORIGIN, "Cookie": self.headers["Cookie"]})
        self.assertEqual(second_auth.status, 200)
        second = await second_auth.json()
        shared_cookie = f"{COOKIE}={second_auth.cookies[COOKIE].value}"
        self.assertEqual(shared_cookie, self.headers["Cookie"])
        self.assertEqual(second["csrf"], self.headers["X-CSRF-Token"])
        # The first window retains its CSRF value, but the browser sends the shared cookie.
        first_window_headers = {**self.headers, "Cookie": shared_cookie}
        self.clock.advance(5)
        event = await self.client.post("/api/playback/event", json={
            "playback_id": playback, "seq": 2, "event": "progress", "position": 5,
        }, headers=first_window_headers)
        self.assertEqual(event.status, 200)
        self.assertEqual((await event.json())["credited_seconds"], 5)
        stats = await self.client.get("/api/stats?period=all", headers=first_window_headers)
        self.assertEqual((await stats.json())["total_seconds"], 5)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM player_sessions WHERE user_id=42").fetchone()[0], 1)

    async def test_different_user_expired_and_invalid_cookies_do_not_reuse_session(self):
        other_auth = await self.client.post("/api/auth", json={"initData": signed_data(43, self.clock())},
                                            headers={"Origin": ORIGIN, "Cookie": self.headers["Cookie"]})
        self.assertEqual(other_auth.status, 200)
        other = await other_auth.json()
        other_cookie = f"{COOKIE}={other_auth.cookies[COOKIE].value}"
        self.assertNotEqual(other_cookie, self.headers["Cookie"])
        self.assertNotEqual(other["csrf"], self.headers["X-CSRF-Token"])
        crossed = {**self.headers, "Cookie": other_cookie}
        self.assertEqual((await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=crossed)).status, 403)
        other_headers = {**crossed, "X-CSRF-Token": other["csrf"]}
        self.assertEqual((await self.client.get("/api/media/video000071", headers=other_headers)).status, 404)
        self.clock.advance(12 * 3600 + 1)
        for cookie in (self.headers["Cookie"], f"{COOKIE}={'0' * 64}"):
            with self.subTest(cookie=cookie):
                fresh = await self.client.post("/api/auth", json={"initData": signed_data(42, self.clock())},
                                               headers={"Origin": ORIGIN, "Cookie": cookie})
                self.assertEqual(fresh.status, 200)
                self.assertNotEqual(f"{COOKIE}={fresh.cookies[COOKIE].value}", cookie)
                self.assertNotEqual((await fresh.json())["csrf"], self.headers["X-CSRF-Token"])
        self.assertEqual((await self.client.get("/api/library", headers=self.headers)).status, 401)

    async def test_saved_audio_range_head_and_singleflight_cache(self):
        response = await self.client.get("/api/media/video000071", headers={**self.headers, "Range": "bytes=10-19"})
        self.assertEqual(response.status, 206)
        self.assertEqual(response.headers["Content-Range"], "bytes 10-19/1000")
        self.assertEqual(await response.read(), self.downloader.content[10:20])
        response = await self.client.head("/api/media/video000071", headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.headers["Content-Length"], "1000")
        self.assertEqual(await response.read(), b"")
        cache = self.app[STATE]["cache"]
        await asyncio.gather(cache.get("server-only-file-id"), cache.get("server-only-file-id"))
        self.assertEqual(self.downloader.calls, 1)
        self.assertFalse(list(cache.directory.glob("*.part")))

    async def test_playback_api_exact_track_stats_seq_duplicates_and_cross_user(self):
        started = await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=self.headers)
        playback = (await started.json())["playback_id"]
        async def send(seq, kind, position, headers=None):
            return await self.client.post("/api/playback/event", json={"playback_id": playback, "seq": seq, "event": kind, "position": position}, headers=headers or self.headers)
        self.assertEqual((await send(1, "playing", 0)).status, 200)
        self.clock.advance(5)
        self.assertEqual((await (await send(2, "progress", 5)).json())["credited_seconds"], 5)
        self.assertEqual((await send(2, "progress", 5)).status, 200)
        stats = await (await self.client.get("/api/stats?period=7d", headers=self.headers)).json()
        self.assertEqual(stats["total_seconds"], 5)
        self.assertEqual(stats["tracks"][0]["id"], "video000071")
        self.assertEqual((await send(3, "progress", 10, await self.login(43))).status, 409)

    async def test_large_unsupported_files_are_explained_and_not_exposed(self):
        self.downloader.error = PlayerError(422, "unsupported_media", "MP3 больше 20 МБ.")
        response = await self.client.get("/api/media/video000071", headers=self.headers)
        self.assertEqual(response.status, 422)
        self.assertIn("20 МБ", (await response.json())["error"]["message"])
        library = await (await self.client.get("/api/library", headers=self.headers)).json()
        self.assertFalse(library["tracks"][0]["supported"])
        self.assertNotIn(TOKEN, json.dumps(library))

    async def test_group_artist_and_full_performer_are_separate_in_library_and_stats(self):
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000073", "Artist & Guest", "Duet", self.store.path, file_id="duet")
        library = await (await self.client.get("/api/library", headers=self.headers)).json()
        track = next(track for track in library["tracks"] if track["id"] == "video000073")
        self.assertEqual(track["artist"], "Artist")
        self.assertEqual(track["performer"], "Artist & Guest")
        playback = self.store.start(42, track, None)["playback_id"]
        self.store.event(42, {"playback_id": playback, "seq": 1, "event": "playing", "position": 0})
        self.clock.advance(5)
        self.store.event(42, {"playback_id": playback, "seq": 2, "event": "progress", "position": 5})
        self.assertEqual(self.store.stats(42, "all")["artists"], [{"artist": "Artist", "seconds": 5}])

    async def test_actual_mp3_duration_is_read_from_cached_audio(self):
        path = Path(self.directory.name) / "source.mp3"
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
                        "-t", "1", "-c:a", "libmp3lame", "-y", str(path)], check=True, capture_output=True)
        self.downloader.content = path.read_bytes()
        response = await self.client.get("/api/media/video000071", headers=self.headers)
        await response.read()
        library = await (await self.client.get("/api/library", headers=self.headers)).json()
        duration = library["tracks"][0]["duration_seconds"]
        self.assertGreater(duration, 0.9)
        self.assertLess(duration, 1.2)

    async def test_favorites_update_existing_bot_flags_and_reconciliation_queue(self):
        response = await self.client.post("/api/favorites", json={"track_id": "video000071", "favorite": True}, headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["track_ids"], ["video000071"])
        library = await (await self.client.get("/api/library", headers=self.headers)).json()
        self.assertTrue(library["tracks"][0]["favorite"])
        self.assertTrue(library["tracks"][0]["added_at"].endswith("+00:00"))
        telegram = SimpleNamespace(create_forum_topic=AsyncMock(return_value=SimpleNamespace(message_thread_id=11)),
                                   copy_message=AsyncMock(return_value=SimpleNamespace(message_id=801)), delete_message=AsyncMock())
        application = SimpleNamespace(bot=telegram, bot_data={})
        original = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.backfill_favorite_topic(application)
        telegram.copy_message.assert_awaited_once_with(chat_id=42, from_chat_id=42, message_id=701,
                                                       message_thread_id=11, disable_notification=True)
        response = await self.client.post("/api/favorites", json={"track_id": "video000071", "favorite": False}, headers=self.headers)
        self.assertEqual((await response.json())["track_ids"], [])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT pending_delete FROM favorite_copies").fetchone()[0], 1)
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.backfill_favorite_topic(application)
        telegram.delete_message.assert_awaited_once_with(chat_id=42, message_id=801)
        other = await self.login(43)
        self.assertEqual((await self.client.post("/api/favorites", json={"track_id": "video000071", "favorite": True}, headers=other)).status, 404)
        self.assertEqual((await self.client.post("/api/favorites", json={"track_id": "video000071", "favorite": "yes"}, headers=self.headers)).status, 400)

    def favorite_application(self, copy_hook=None, delete_hook=None):
        created, deleted = [], []
        async def copy_message(**kwargs):
            message_id = 801 + len(created)
            created.append(message_id)
            if copy_hook:
                await copy_hook()
            return SimpleNamespace(message_id=message_id)
        async def delete_message(**kwargs):
            if delete_hook:
                await delete_hook()
            deleted.append(kwargs["message_id"])
        telegram = SimpleNamespace(create_forum_topic=AsyncMock(return_value=SimpleNamespace(message_thread_id=11)),
                                   copy_message=AsyncMock(side_effect=copy_message), delete_message=AsyncMock(side_effect=delete_message))
        return SimpleNamespace(bot=telegram, bot_data={}), created, deleted

    def forwarded_application(self, copy_hook=None, delete_hook=None):
        app, created, deleted = self.favorite_application(copy_hook, delete_hook)
        async def delete_messages(chat_id, ids, **kwargs):
            await app.bot.delete_message(chat_id=chat_id, message_id=ids[0])
        app.bot_data["reaction_client"] = SimpleNamespace(
            get_messages=AsyncMock(return_value=SimpleNamespace(
                audio=SimpleNamespace(), file=SimpleNamespace(performer="Forwarded artist", title="Forwarded song"),
                reply_to=SimpleNamespace(reply_to_top_id=400),
            )), delete_messages=delete_messages,
        )
        return app, created, deleted

    async def set_api_favorite(self, enabled):
        response = await self.client.post("/api/favorites", json={"track_id": "video000071", "favorite": enabled}, headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["track_ids"], ["video000071"] if enabled else [])

    async def test_stale_backfill_enable_snapshot_cannot_resurrect_api_unfavorite(self):
        app, created, deleted = self.favorite_application()
        original_connection, original_sync = bot.history_connection, bot.sync_favorite_copy
        ready, release = asyncio.Event(), asyncio.Event()
        async def stale_sync(*args, **kwargs):
            ready.set()
            await release.wait()
            return await original_sync(*args, **kwargs)
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original_connection(self.store.path)):
            await self.set_api_favorite(True)
            with patch.object(bot, "sync_favorite_copy", side_effect=stale_sync):
                task = asyncio.create_task(bot.backfill_favorite_topic(app))
                await asyncio.wait_for(ready.wait(), 1)
                try:
                    await self.set_api_favorite(False)
                finally:
                    release.set()
                    await asyncio.wait_for(task, 2)
            self.assertEqual((created, deleted), ([], []))
            # A finished copy is not in the snapshot, but unfavoriting still removes it.
            await self.set_api_favorite(True)
            await bot.backfill_favorite_topic(app)
            await self.set_api_favorite(False)
            await bot.backfill_favorite_topic(app)
        self.assertEqual(self.store.favorites(42), [])
        self.assertEqual(created, [801])
        self.assertEqual(deleted, [801])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM favorite_copies").fetchone()[0], 0)

    async def test_unfavorite_during_copy_tracks_and_cleans_actual_id_or_retains_reenabled_copy(self):
        original_connection = bot.history_connection
        for enabled, remove_placeholder in ((False, False), (False, True), (True, False)):
            with self.subTest(latest_enabled=enabled, remove_placeholder=remove_placeholder):
                ready, release = asyncio.Event(), asyncio.Event()
                async def hold_copy():
                    ready.set()
                    await release.wait()
                app, created, deleted = self.favorite_application(copy_hook=hold_copy)
                with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original_connection(self.store.path)):
                    task = asyncio.create_task(bot.sync_favorite_copy(app, 42, 701, True))
                    await asyncio.wait_for(ready.wait(), 1)
                    try:
                        await self.set_api_favorite(False)
                        if remove_placeholder:
                            other_app = SimpleNamespace(bot=app.bot, bot_data={})
                            await bot.retry_pending_favorite_deletions(other_app)
                        if enabled:
                            await self.set_api_favorite(True)
                    finally:
                        release.set()
                        await asyncio.wait_for(task, 2)
                with closing(self.store.connect()) as db:
                    row = db.execute("SELECT favorite_message_id,pending_delete FROM favorite_copies").fetchone()
                self.assertEqual(created, [801])
                if enabled:
                    self.assertEqual(tuple(row), (801, 0))
                    self.assertEqual(deleted, [])
                else:
                    self.assertIsNone(row)
                    self.assertEqual(deleted, [801])

    async def test_pending_delete_rechecks_latest_intent_and_reenable_during_delete_recreates_known_copy(self):
        ready, release = asyncio.Event(), asyncio.Event()
        async def hold_delete():
            ready.set()
            await release.wait()
        app, created, deleted = self.favorite_application(delete_hook=hold_delete)
        original_connection = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original_connection(self.store.path)):
            await bot.sync_favorite_copy(app, 42, 701, True)
            await self.set_api_favorite(False)
            await self.set_api_favorite(True)
            await asyncio.wait_for(bot.retry_pending_favorite_deletions(app), 1)
            self.assertFalse(ready.is_set())
            self.assertEqual(deleted, [])
            await self.set_api_favorite(False)
            task = asyncio.create_task(bot.retry_pending_favorite_deletions(app))
            await asyncio.wait_for(ready.wait(), 1)
            try:
                await self.set_api_favorite(True)
            finally:
                release.set()
                await asyncio.wait_for(task, 2)
            await bot.backfill_favorite_topic(app)
        self.assertEqual(self.store.favorites(42), ["video000071"])
        self.assertEqual(deleted, [801])
        self.assertEqual(created, [801, 802])
        with closing(self.store.connect()) as db:
            self.assertEqual(tuple(db.execute("SELECT favorite_message_id,pending_delete FROM favorite_copies").fetchone()), (802, 0))

    async def test_unknown_delete_outcome_keeps_actual_id_pending_and_reenabled_intent_recovers(self):
        ready, release = asyncio.Event(), asyncio.Event()
        async def hold_copy():
            ready.set()
            await release.wait()
        attempts = 0
        async def uncertain_delete():
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                deleted.append(801)  # Telegram deleted it, but its response was lost.
            if attempts <= 3:
                raise bot.NetworkError("response lost")
            raise bot.BadRequest("message to delete not found")
        app, created, deleted = self.favorite_application(copy_hook=hold_copy, delete_hook=uncertain_delete)
        original_connection = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original_connection(self.store.path)):
            task = asyncio.create_task(bot.sync_favorite_copy(app, 42, 701, True))
            await asyncio.wait_for(ready.wait(), 1)
            await self.set_api_favorite(False)
            release.set()
            with patch.object(bot.asyncio, "sleep", new_callable=AsyncMock):
                await asyncio.wait_for(task, 2)
            with closing(self.store.connect()) as db:
                row = db.execute("SELECT favorite_message_id,pending_delete,delete_started FROM favorite_copies").fetchone()
                self.assertEqual(tuple(row), (801, 1, 1))
            await self.set_api_favorite(True)
            await bot.backfill_favorite_topic(app)
        self.assertEqual(attempts, 4)
        self.assertEqual(deleted, [801])
        self.assertEqual(created, [801, 802])
        self.assertEqual(self.store.favorites(42), ["video000071"])
        with closing(self.store.connect()) as db:
            self.assertEqual(tuple(db.execute("SELECT favorite_message_id,pending_delete,delete_started FROM favorite_copies").fetchone()), (802, 0, 0))

    async def test_untracked_started_delete_reheart_survives_restart_and_recopies(self):
        app, created, deleted = self.forwarded_application()
        original = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.sync_favorite_copy(app, 42, 9901, True)
            with closing(self.store.connect()) as db, db:
                db.execute("UPDATE favorite_copies SET pending_delete=1,desired_favorite=0 WHERE source_message_id=9901")
            await bot.sync_favorite_copy(app, 42, 9901, True)
            self.assertEqual(created, [801])
            self.assertEqual(deleted, [])
            with closing(self.store.connect()) as db, db:
                db.execute("UPDATE favorite_copies SET pending_delete=1,delete_started=1,artist=NULL,title=NULL WHERE source_message_id=9901")
            self.assertTrue(await bot.sync_favorite_copy(app, 42, 9901, True))
            restarted = SimpleNamespace(bot=app.bot, bot_data={})
            await bot.backfill_favorite_topic(restarted)
        self.assertEqual(created, [801, 802])
        self.assertEqual(deleted, [801])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sent_tracks WHERE message_id=9901").fetchone()[0], 0)
            self.assertEqual(tuple(db.execute("SELECT favorite_message_id,pending_delete FROM favorite_copies WHERE source_message_id=9901").fetchone()), (802, 0))
        self.assertEqual(app.bot_data["reaction_client"].get_messages.await_count, 1)

    async def test_untracked_reheart_intent_survives_interrupted_unknown_delete_and_restart(self):
        ready = asyncio.Event()
        attempts = 0
        async def uncertain_delete():
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                deleted.append(801)
            if attempts <= 3:
                raise bot.NetworkError("response lost")
            if attempts == 4:
                ready.set()
                await asyncio.Event().wait()
            raise bot.BadRequest("message to delete not found")
        app, created, deleted = self.forwarded_application(delete_hook=uncertain_delete)
        original = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.sync_favorite_copy(app, 42, 9901, True)
            with patch.object(bot.asyncio, "sleep", new_callable=AsyncMock):
                await bot.sync_favorite_copy(app, 42, 9901, False)
            task = asyncio.create_task(bot.sync_favorite_copy(app, 42, 9901, True))
            await asyncio.wait_for(ready.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            restarted = SimpleNamespace(bot=app.bot, bot_data={})
            await bot.backfill_favorite_topic(restarted)
        self.assertEqual(created, [801, 802])
        self.assertEqual(deleted, [801])
        self.assertEqual(attempts, 5)
        with closing(self.store.connect()) as db:
            self.assertEqual(tuple(db.execute("SELECT favorite_message_id,pending_delete FROM favorite_copies WHERE source_message_id=9901").fetchone()), (802, 0))

    async def test_untracked_off_on_during_delete_follows_latest_intent_including_false_cancel(self):
        original = bot.history_connection
        for enabled, source_id in ((True, 9901), (False, 9902)):
            with self.subTest(latest_enabled=enabled):
                ready, release = asyncio.Event(), asyncio.Event()
                attempts = 0
                async def hold_delete():
                    nonlocal attempts
                    attempts += 1
                    if attempts == 1:
                        ready.set()
                        await release.wait()
                    else:
                        raise bot.TelegramError("another delete already in flight")
                app, created, deleted = self.forwarded_application(delete_hook=hold_delete)
                with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
                    await bot.sync_favorite_copy(app, 42, source_id, True)
                    task = asyncio.create_task(bot.sync_favorite_copy(app, 42, source_id, False))
                    await asyncio.wait_for(ready.wait(), 1)
                    other = SimpleNamespace(bot=app.bot, bot_data=dict(app.bot_data))
                    other.bot_data.pop("favorite_locks", None)
                    try:
                        await bot.sync_favorite_copy(other, 42, source_id, True)
                        if not enabled:
                            await bot.sync_favorite_copy(other, 42, source_id, False)
                    finally:
                        release.set()
                        await asyncio.wait_for(task, 2)
                    await bot.backfill_favorite_topic(SimpleNamespace(bot=app.bot, bot_data={}))
                self.assertEqual(created, [801, 802] if enabled else [801])
                self.assertEqual(deleted, [801])
                with closing(self.store.connect()) as db:
                    row = db.execute("SELECT favorite_message_id,pending_delete FROM favorite_copies WHERE source_message_id=?", (source_id,)).fetchone()
                self.assertEqual(tuple(row) if row else None, (802, 0) if enabled else None)

    async def test_untracked_false_during_replacement_copy_does_not_resurrect_intent(self):
        ready, release = asyncio.Event(), asyncio.Event()
        copies = 0
        async def hold_replacement():
            nonlocal copies
            copies += 1
            if copies == 2:
                ready.set()
                await release.wait()
        app, created, deleted = self.forwarded_application(copy_hook=hold_replacement)
        original = bot.history_connection
        with patch.object(bot, "history_connection", side_effect=lambda db_path=None: original(self.store.path)):
            await bot.sync_favorite_copy(app, 42, 9901, True)
            with closing(self.store.connect()) as db, db:
                db.execute("UPDATE favorite_copies SET pending_delete=1,delete_started=1 WHERE source_message_id=9901")
            await bot.sync_favorite_copy(app, 42, 9901, True)
            restarted = SimpleNamespace(bot=app.bot, bot_data={})
            task = asyncio.create_task(bot.backfill_favorite_topic(restarted))
            await asyncio.wait_for(ready.wait(), 1)
            other = SimpleNamespace(bot=app.bot, bot_data={})
            try:
                await bot.sync_favorite_copy(other, 42, 9901, False)
            finally:
                release.set()
                await asyncio.wait_for(task, 2)
            await bot.backfill_favorite_topic(restarted)
        self.assertEqual(created, [801, 802])
        self.assertEqual(deleted, [801, 802])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM favorite_copies WHERE source_message_id=9901").fetchone()[0], 0)

    async def test_owned_playlist_crud_order_validation_persistence_and_delete_keeps_songs(self):
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000073", "Artist", "Other song", self.store.path, file_id="other-file")
        bot.record_sent_track(43, "https://www.youtube.com/watch?v=video000074", "Other owner", "Private", self.store.path, file_id="private-file")
        response = await self.client.post("/api/playlists", json={"name": " Поездка "}, headers=self.headers)
        self.assertEqual(response.status, 201)
        playlist = (await response.json())["playlist"]
        self.assertEqual(playlist["name"], "Поездка")
        path = f"/api/playlists/{playlist['id']}"
        ids = ["video000073", "video000071"]
        response = await self.client.post(path, json={"name": "В дороге", "track_ids": ids}, headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["playlist"]["track_ids"], ids)
        restarted = Store(self.store.path, self.clock)
        self.assertEqual(restarted.playlists(42)[0]["track_ids"], ids)
        for data in ({"track_ids": ["video000074"]}, {"track_ids": ["video000072"]}):
            self.assertEqual((await self.client.post(path, json=data, headers=self.headers)).status, 404)
        for data in ({"name": ""}, {"name": "x" * 101}, {"track_ids": ["video000071"] * 501}, {"track_ids": ["video000071"] * 2}):
            self.assertEqual((await self.client.post(path, json=data, headers=self.headers)).status, 400)
        other = await self.login(43)
        self.assertEqual((await (await self.client.get("/api/playlists", headers=other)).json())["playlists"], [])
        self.assertEqual((await self.client.post(path, json={"name": "Hijack"}, headers=other)).status, 404)
        self.assertEqual((await self.client.post(path + "/delete", json={}, headers=other)).status, 404)
        with closing(self.store.connect()) as db:
            count = db.execute("SELECT COUNT(*) FROM sent_tracks").fetchone()[0]
        self.assertEqual((await self.client.post(path + "/delete", json={}, headers=self.headers)).status, 200)
        self.assertEqual((await (await self.client.get("/api/playlists", headers=self.headers)).json())["playlists"], [])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sent_tracks").fetchone()[0], count)

    async def test_catalog_routes_only_pass_authenticated_user_and_block_cross_site_search(self):
        response = await self.client.get("/api/search?q=Artist", headers=self.headers)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["results"][0]["id"], "video000073")
        response = await self.client.post("/api/library/add", json={"url": "https://youtu.be/video000073", "user_id": 43}, headers=self.headers)
        self.assertEqual(response.status, 202)
        self.assertEqual((await response.json())["job"]["id"], "test-job")
        self.assertIn(("add", 42, "https://youtu.be/video000073"), self.catalog.calls)
        response = await self.client.get("/api/jobs/test-job", headers=self.headers)
        self.assertEqual((await response.json())["job"]["status"], "done")
        other = await self.login(43)
        self.assertEqual((await self.client.get("/api/jobs/test-job", headers=other)).status, 404)
        calls = len(self.catalog.calls)
        self.assertEqual((await self.client.get("/api/search?q=Artist", headers={**self.headers, "Sec-Fetch-Site": "cross-site"})).status, 403)
        self.assertEqual(len(self.catalog.calls), calls)


class CacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_capacity_eviction_pinned_response_and_partial_files(self):
        with tempfile.TemporaryDirectory() as directory:
            downloader = FakeDownloader(b"x" * 11_000_000)
            cache = MediaCache(Path(directory), downloader, max_bytes=20_000_000)
            async with cache.lease("first") as first:
                with self.assertRaises(PlayerError) as error:
                    await cache.get("second")
                self.assertEqual(error.exception.code, "cache_busy")
                self.assertTrue(first.is_file())
                self.assertFalse(list(cache.directory.glob("*.part")))
            second = await cache.get("second")
            self.assertFalse(first.is_file())
            self.assertTrue(second.is_file())
            self.assertLessEqual(sum(path.stat().st_size for path in cache.directory.glob("*.mp3")), cache.max_bytes)
            await asyncio.gather(cache.get("second"), cache.get("second"))
            self.assertEqual(downloader.calls, 3)


if __name__ == "__main__":
    unittest.main()
