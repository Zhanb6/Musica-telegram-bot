import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

import bot
import test_player as fixtures
from player.server import COOKIE, Config, create_app
from player.store import PlayerError, Store


class HiddenStoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(Path(directory.name) / "history.sqlite3", fixtures.Clock())
        for user in (42, 43):
            bot.record_sent_track(user, "https://www.youtube.com/watch?v=video000071", "Artist", "Song",
                                  self.store.path, file_id=f"private-{user}", message_id=701)
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000072", "Artist", "Video only",
                              self.store.path, file_id="video", media_type="mp4")

    def test_flags_are_owned_persistent_idempotent_and_restore_without_losing_music(self):
        original = self.store.track(42, "video000071")
        self.assertIs(original["hidden"], False)
        for _ in range(2):
            self.assertEqual(self.store.visibility(42, "video000071", True),
                             {"track_id": "video000071", "hidden": True})
        self.assertIs(self.store.track(42, "video000071")["hidden"], True)
        self.assertIs(self.store.track(43, "video000071")["hidden"], False)
        reopened = Store(self.store.path, self.store.clock)
        self.assertIs(reopened.track(42, "video000071")["hidden"], True)
        self.assertEqual(len(reopened.tracks(42)), 1)
        reopened.visibility(42, "video000071", False)
        self.assertEqual(reopened.track(42, "video000071"), original)
        with closing(reopened.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sent_tracks").fetchone()[0], 3)
            self.assertEqual(tuple(db.execute("SELECT hidden FROM player_hidden_tracks WHERE user_id=42").fetchone()), (0,))

    def test_visibility_preserves_favorites_playlist_statistics_and_media_identity(self):
        self.store.favorite(42, "video000071", True)
        playlist = self.store.create_playlist(42, "Saved")
        self.store.update_playlist(42, playlist["id"], {"track_ids": ["video000071"]})
        playback = self.store.start(42, self.store.track(42, "video000071"), 100)["playback_id"]
        self.store.event(42, {"playback_id": playback, "seq": 1, "event": "playing", "position": 0})
        self.store.clock.advance(5)
        self.store.event(42, {"playback_id": playback, "seq": 2, "event": "progress", "position": 5})
        with closing(self.store.connect()) as db:
            before = [tuple(row) for row in db.execute("SELECT * FROM sent_tracks ORDER BY chat_id,video_id")]
        before_stats = self.store.stats(42, "all")
        before_playlists = self.store.playlists(42)
        for hidden in (True, False):
            self.store.visibility(42, "video000071", hidden)
            self.assertEqual(self.store.favorites(42), ["video000071"])
            self.assertEqual(self.store.playlists(42), before_playlists)
            self.assertEqual(self.store.stats(42, "all"), before_stats)
            self.assertEqual(self.store.track(42, "video000071")["audio_file_id"], "private-42")
        with closing(self.store.connect()) as db:
            self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM sent_tracks ORDER BY chat_id,video_id")], before)

    def test_visibility_rejects_missing_foreign_video_only_and_non_boolean_values(self):
        for user, track in ((99, "video000071"), (42, "video000072"), (42, "video000999")):
            with self.subTest(user=user, track=track), self.assertRaises(PlayerError) as error:
                self.store.visibility(user, track, True)
            self.assertEqual(error.exception.status, 404)
        for track, hidden in ((None, True), ([], True), ("video000071", 1), ("video000071", "false"), ("video000071", None)):
            with self.subTest(track=track, hidden=hidden), self.assertRaises(PlayerError) as error:
                self.store.visibility(42, track, hidden)
            self.assertEqual(error.exception.status, 400)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM player_hidden_tracks").fetchone()[0], 0)


class HiddenApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.clock = fixtures.Clock()
        self.store = Store(root / "history.sqlite3", self.clock)
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000071", "Artist", "Song",
                              self.store.path, file_id="server-private-file")
        bot.record_sent_track(43, "https://www.youtube.com/watch?v=video000071", "Artist", "Song",
                              self.store.path, file_id="other-private-file")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000072", "Artist", "Video",
                              self.store.path, file_id="video", media_type="mp4")
        config = Config(fixtures.TOKEN, fixtures.ORIGIN, self.store.path, root / "cache")
        self.client = TestClient(TestServer(create_app(config, store=self.store,
                                                     downloader=fixtures.FakeDownloader(), catalog=fixtures.FakeCatalog())))
        await self.client.start_server()
        self.headers = await self.login(42)

    async def asyncTearDown(self):
        await self.client.close()
        self.directory.cleanup()

    async def login(self, user):
        response = await self.client.post("/api/auth", json={"initData": fixtures.signed_data(user, self.clock())},
                                          headers={"Origin": fixtures.ORIGIN})
        self.assertEqual(response.status, 200)
        return {"Origin": fixtures.ORIGIN, "X-CSRF-Token": (await response.json())["csrf"],
                "Cookie": f"{COOKIE}={response.cookies[COOKIE].value}"}

    async def test_hide_restore_library_and_media_remain_owned_and_available(self):
        response = await self.client.get("/api/library", headers=self.headers)
        original = (await response.json())["tracks"]
        self.assertEqual(len(original), 1)
        self.assertIs(original[0]["hidden"], False)
        for hidden in (True, True, False):
            response = await self.client.post("/api/library/visibility", json={"track_id": "video000071", "hidden": hidden}, headers=self.headers)
            self.assertEqual(response.status, 200)
            self.assertEqual(await response.json(), {"track_id": "video000071", "hidden": hidden})
            library = await (await self.client.get("/api/library", headers=self.headers)).json()
            self.assertEqual(len(library["tracks"]), 1)
            self.assertIs(library["tracks"][0]["hidden"], hidden)
            self.assertNotIn("audio_file_id", library["tracks"][0])
            media = await self.client.get("/api/media/video000071", headers={**self.headers, "Range": "bytes=0-0"})
            self.assertEqual(media.status, 206)
            self.assertEqual(await media.read(), b"0")
        self.assertEqual((await (await self.client.get("/api/library", headers=self.headers)).json())["tracks"], original)

    async def test_api_rejects_unauthenticated_bad_origin_csrf_and_invalid_payloads(self):
        payload = {"track_id": "video000071", "hidden": True}
        invalid_headers = (({"Origin": fixtures.ORIGIN}, 401),
                           ({**self.headers, "Origin": "https://other.example"}, 403),
                           ({**self.headers, "X-CSRF-Token": "wrong"}, 403),
                           ({**self.headers, "Sec-Fetch-Site": "cross-site"}, 403))
        for headers, expected in invalid_headers:
            response = await self.client.post("/api/library/visibility", json=payload, headers=headers)
            self.assertEqual(response.status, expected)
        for body in ([], {}, {"track_id": "video000071", "hidden": 1}, {"track_id": "video000071", "hidden": "true"},
                     {"track_id": [], "hidden": True}):
            response = await self.client.post("/api/library/visibility", json=body, headers=self.headers)
            self.assertEqual(response.status, 400)
        response = await self.client.post("/api/library/visibility", data="not-json", headers=self.headers)
        self.assertEqual(response.status, 400)
        response = await self.client.post("/api/library/visibility", data="{", headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(response.status, 400)
        self.assertIs(self.store.track(42, "video000071")["hidden"], False)

    async def test_foreign_or_video_only_cannot_set_flags_and_same_video_is_isolated(self):
        stranger = await self.login(99)
        for headers, track in ((stranger, "video000071"), (self.headers, "video000072"), (self.headers, "video000999")):
            response = await self.client.post("/api/library/visibility", json={"track_id": track, "hidden": True}, headers=headers)
            self.assertEqual(response.status, 404)
        response = await self.client.post("/api/library/visibility", json={"track_id": "video000071", "hidden": True}, headers=self.headers)
        self.assertEqual(response.status, 200)
        other = await self.login(43)
        library = await (await self.client.get("/api/library", headers=other)).json()
        self.assertIs(library["tracks"][0]["hidden"], False)
        self.assertIs(self.store.track(42, "video000071")["hidden"], True)


if __name__ == "__main__":
    unittest.main()
