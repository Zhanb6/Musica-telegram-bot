import asyncio
import hashlib
import hmac
import json
import sqlite3
import subprocess
import tempfile
import unittest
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

    def test_daily_utc_split_periods_snapshots_and_restart_persistence(self):
        self.clock.now = datetime(2026, 11, 29, 23, 59, 58, tzinfo=timezone.utc).timestamp()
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

    def test_old_history_additive_migration_preserves_existing_download_rows(self):
        old = Path(self.directory.name) / "old.sqlite3"
        with closing(sqlite3.connect(old)) as db, db:
            db.execute("CREATE TABLE sent_tracks(chat_id INTEGER, video_id TEXT, song_key TEXT, sent_at TEXT, PRIMARY KEY(chat_id,video_id))")
            db.execute("INSERT INTO sent_tracks VALUES(42,'video000071','artist|song','2020-01-01')")
        migrated = Store(old, self.clock)
        with closing(migrated.connect()) as db:
            row = db.execute("SELECT chat_id,video_id,song_key,sent_at FROM sent_tracks").fetchone()
        self.assertEqual(tuple(row), (42, "video000071", "artist|song", "2020-01-01"))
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


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.clock = Clock()
        self.store = Store(root / "history.sqlite3", self.clock)
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000071", "Artist", "Song", self.store.path, file_id="server-only-file-id")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000072", "Artist", "Video only", self.store.path, file_id="video", media_type="mp4")
        self.downloader = FakeDownloader()
        config = Config(TOKEN, ORIGIN, self.store.path, root / "cache")
        self.app = create_app(config, store=self.store, downloader=self.downloader)
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        self.headers = await self.login()

    async def asyncTearDown(self):
        await self.client.close()
        self.directory.cleanup()

    async def login(self, user=42):
        response = await self.client.post("/api/auth", json={"initData": signed_data(user, self.clock())}, headers={"Origin": ORIGIN})
        self.assertEqual(response.status, 200)
        data = await response.json()
        cookie = response.cookies[COOKIE]
        self.assertTrue(cookie["httponly"] and cookie["secure"])
        return {"Origin": ORIGIN, "X-CSRF-Token": data["csrf"], "Cookie": f"{COOKIE}={cookie.value}"}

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
