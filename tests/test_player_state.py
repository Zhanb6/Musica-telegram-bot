import asyncio
import copy
import io
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import aiohttp
from aiohttp.test_utils import TestClient, TestServer

import bot
import test_player as fixtures
from player.server import COOKIE, MAX_JSON_BYTES, Config, create_app
from player.store import PlayerError, Store


def preferences(**changes):
    return {"queue": [], "context": [], "contextTrack": None, "shuffle": False, "repeat": "off", "sort": "recent", **changes}


def seed(store):
    for identity, artist in (("video000071", "Artist"), ("video000073", "Artist"), ("video000074", "Other"), ("video000076", "Hidden")):
        bot.record_sent_track(42, f"https://www.youtube.com/watch?v={identity}", artist, identity, store.path, file_id=f"private-{identity}")
    bot.record_sent_track(43, "https://www.youtube.com/watch?v=video000075", "Foreign", "Foreign song", store.path, file_id="private-foreign")
    store.visibility(42, "video000076", True)


class PlayerStateStoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.clock = fixtures.Clock()
        self.store = Store(Path(directory.name) / "history.sqlite3", self.clock)
        seed(self.store)

    def play(self, identity="video000071", duration=400, position=0):
        playback = self.store.start(42, self.store.track(42, identity), duration)["playback_id"]
        self.store.event(42, {"playback_id": playback, "seq": 1, "event": "playing", "position": position})
        return playback

    def test_settings_cas_restart_owner_isolation_and_explicit_duplicate_requests(self):
        self.assertEqual(self.store.player_state(42), {"revision": 0, "preferences": preferences(), "updated_at": None, "resume": None})
        value = preferences(queue=["video000071", "video000071", "video000076"], context=["video000074", "video000071"],
                            contextTrack="video000071", shuffle=True, repeat="all", sort="artist")
        saved = self.store.save_player_state(42, 0, value)
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(saved["preferences"], value)
        self.assertTrue(saved["updated_at"].endswith("+00:00"))
        with self.assertRaises(PlayerError) as error:
            self.store.save_player_state(42, 0, preferences())
        self.assertEqual(error.exception.code, "state_conflict")
        self.assertEqual(Store(self.store.path, self.clock).player_state(42), saved)
        self.assertEqual(self.store.player_state(43)["revision"], 0)
        self.assertEqual(self.store.player_state(42)["preferences"], value)

    def test_simultaneous_devices_cannot_overwrite_the_same_revision(self):
        def save(identity):
            try:
                return self.store.save_player_state(42, 0, preferences(queue=[identity]))["revision"]
            except PlayerError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(save, ["video000071", "video000074"]))
        self.assertCountEqual(outcomes, [1, "state_conflict"])
        self.assertEqual(self.store.player_state(42)["revision"], 1)

    def test_invalid_preferences_never_write_and_legacy_values_are_sanitized(self):
        variants = [preferences(queue=["video000075"]), preferences(context=["missing"]), preferences(queue=["video000071"] * 2001),
                    preferences(context=["video000071", "video000071"]), preferences(contextTrack="video000071"),
                    preferences(shuffle=1), preferences(repeat="forever"), preferences(sort=[]), preferences(extra="bad"), {}, [], None]
        for value in variants:
            with self.subTest(value=value), self.assertRaises(PlayerError) as error:
                self.store.save_player_state(42, 0, value)
            self.assertEqual(error.exception.status, 400)
        for revision in (True, -1, 0.5, float("nan"), 2**53, "0"):
            with self.subTest(revision=revision), self.assertRaises(PlayerError):
                self.store.save_player_state(42, revision, preferences())
        self.assertEqual(self.store.player_state(42)["revision"], 0)
        self.store.save_player_state(42, 0, preferences(queue=["video000071", "video000073"], context=["video000071"]))
        with closing(self.store.connect()) as db, db:
            db.execute("UPDATE player_sync_state SET preferences=? WHERE user_id=42", (json.dumps({"queue": ["video000071", "video000071", "missing"],
                       "context": ["video000071", "video000071", "video000075"], "contextTrack": "missing", "shuffle": "yes", "repeat": [], "sort": "bad"}),))
        tracks = self.store.tracks(42)
        next(track for track in tracks if track["id"] == "video000073")["supported"] = False
        state = self.store.player_state(42, tracks)
        self.assertEqual(state["preferences"], preferences(queue=["video000071", "video000071"], context=["video000071"]))
        with closing(self.store.connect()) as db, db:
            db.execute("UPDATE player_sync_state SET preferences='broken json' WHERE user_id=42")
        self.assertEqual(self.store.player_state(42)["preferences"], preferences())
        self.assertEqual(self.store.player_state(42)["revision"], 1)

    def test_actual_playing_journal_and_resume_preserve_credit_and_sequence_idempotence(self):
        self.store.save_player_state(42, 0, preferences(queue=["video000071"]))
        playback = self.store.start(42, self.store.track(42, "video000071"), 400)["playback_id"]
        self.assertIsNone(self.store.player_state(42)["resume"])
        self.assertEqual(self.store.listening_history(42)["items"], [])
        self.store.event(42, {"playback_id": playback, "seq": 1, "event": "playing", "position": 10})
        self.clock.advance(5)
        progress = {"playback_id": playback, "seq": 2, "event": "progress", "position": 15}
        self.assertEqual(self.store.event(42, progress)["credited_seconds"], 5)
        self.clock.advance(1)
        self.store.event(42, progress)
        self.store.event(42, {"playback_id": playback, "seq": 3, "event": "seek", "position": 300})
        state = self.store.player_state(42)
        self.assertEqual(state["revision"], 1)
        self.assertEqual(state["resume"]["position"], 300)
        self.assertEqual(state["resume"]["track_id"], "video000071")
        self.assertFalse(state["resume"]["completed"])
        entry = self.store.listening_history(42)["items"][0]
        self.assertEqual((entry["id"], entry["seconds"], entry["position"], entry["event"]), (playback, 5, 300, "seek"))
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 5)
        self.assertIsNone(self.store.player_state(43)["resume"])
        self.store.event(42, {"playback_id": playback, "seq": 4, "event": "ended", "position": 1000})
        self.assertTrue(self.store.player_state(42)["resume"]["completed"])
        self.assertEqual(self.store.player_state(42)["resume"]["position"], 400)
        self.assertEqual(Store(self.store.path, self.clock).listening_history(42)["items"][0]["seconds"], 5)

    def test_journal_survives_new_start_paginates_stably_and_inactive_events_cannot_change_resume(self):
        first = self.play()
        self.clock.advance(1)
        second = self.play("video000073")
        with self.assertRaises(PlayerError):
            self.store.event(42, {"playback_id": first, "seq": 2, "event": "progress", "position": 100})
        first_page = self.store.listening_history(42, limit=1)
        self.assertEqual(first_page["items"][0]["id"], second)
        self.assertIsNotNone(first_page["next_cursor"])
        last_page = self.store.listening_history(42, limit=1, before=first_page["next_cursor"])
        self.assertEqual(last_page["items"][0]["id"], first)
        self.assertIsNone(last_page["next_cursor"])
        self.assertEqual(self.store.listening_history(43)["items"], [])
        self.assertEqual(self.store.player_state(42)["resume"]["track_id"], "video000073")
        for cursor in ("bad", "%%%", "x" * 161, "WzEsMF0", "W05hTiwxXQ"):
            with self.subTest(cursor=cursor), self.assertRaises(PlayerError):
                self.store.listening_history(42, before=cursor)
        for limit in (0, True, 51, "20"):
            with self.assertRaises(PlayerError):
                self.store.listening_history(42, limit=limit)
        self.store.visibility(42, "video000073", True)
        self.assertIsNone(self.store.player_state(42)["resume"])
        self.assertTrue(self.store.listening_history(42)["items"][0]["hidden"])

    def test_existing_active_playback_records_only_new_progress_after_the_update(self):
        playback = self.store.start(42, self.store.track(42, "video000071"), 400)["playback_id"]
        with closing(self.store.connect()) as db, db:
            # Model the pre-update ephemeral playback, without fabricating history.
            db.execute("UPDATE player_playbacks SET position=100,playing=1,seq=3,total=80 WHERE id=?", (playback,))
        self.clock.advance(5)
        event = {"playback_id": playback, "seq": 4, "event": "progress", "position": 105}
        self.assertEqual(self.store.event(42, event)["credited_seconds"], 5)
        history = self.store.listening_history(42)["items"][0]
        self.assertEqual(history["seconds"], 5)
        self.assertEqual(history["started_at"], self.store._timestamp(self.clock() - 5))
        self.clock.advance(1)
        self.store.event(42, event)
        self.assertEqual(self.store.listening_history(42)["items"][0], history)
        self.store.event(42, {"playback_id": playback, "seq": 5, "event": "seek", "position": 200})
        self.store.event(42, {"playback_id": playback, "seq": 6, "event": "pause", "position": 200})
        self.assertEqual(self.store.player_state(42)["resume"]["position"], 200)
        self.assertEqual(self.store.listening_history(42)["items"][0]["seconds"], 5)

    def test_pause_or_seek_can_offer_resume_without_inventing_a_history_entry(self):
        playback = self.store.start(42, self.store.track(42, "video000071"), 400)["playback_id"]
        self.store.event(42, {"playback_id": playback, "seq": 1, "event": "seek", "position": 50})
        self.assertEqual(self.store.player_state(42)["resume"]["position"], 50)
        self.assertEqual(self.store.listening_history(42)["items"], [])
        self.store.event(42, {"playback_id": playback, "seq": 2, "event": "pause", "position": 50})
        self.assertEqual(self.store.player_state(42)["resume"]["position"], 50)
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 0)

    def test_repeated_song_is_shown_once_and_compilation_stays_out_of_the_mix(self):
        def add(identity, artist, title):
            bot.record_sent_track(42, f"https://www.youtube.com/watch?v={identity}", artist, title, self.store.path, file_id=identity)
        add("video000081", "MACAN", "Бонсай")
        add("video000082", "MACAN, Полка", "Запах духов")
        add("video000083", "GOLDEN SOUND", "MACAN, Полка — Запах духов")
        add("video000084", "Топ 10 твоего артиста", "ЛУЧШИЕ ПЕСНИ madk1d 2026 | ТОП 10 ПЕСЕН madk1d 2026 | madk1d 10 best song")
        def duplicates():
            return {track["id"]: track.get("duplicate_of") for track in self.store.tracks(42) if track.get("duplicate_of")}
        self.assertEqual(duplicates(), {"video000083": "video000082"})
        self.store.favorite(42, "video000083", True)
        self.assertEqual(duplicates(), {"video000082": "video000083"})
        self.assertEqual([track["id"] for track in self.store.tracks(42) if track["compilation"]], ["video000084"])
        mix = self.store.mix(42, seed="same")["track_ids"]
        self.assertIn("video000083", mix)
        self.assertFalse({"video000082", "video000084"} & set(mix))
        self.assertEqual(len(self.store.delete_tracks(42, ["video000083"])["deleted"]), 2)
        self.assertFalse({"video000082", "video000083"} & {track["id"] for track in self.store.tracks(42)})

    def test_many_songs_are_deleted_together_and_chat_messages_only_on_request(self):
        def add(user, identity, message, title=None):
            bot.record_sent_track(user, f"https://www.youtube.com/watch?v={identity}", "Artist", title or identity, self.store.path,
                                  file_id=identity, message_id=message)
        def queued():
            with closing(self.store.connect()) as db:
                return [tuple(row) for row in db.execute("SELECT chat_id,message_id FROM song_message_deletions ORDER BY message_id")]
        for number in (1, 2, 3, 4):
            add(42, f"video00008{number}", 800 + number)
        add(42, "video000085", 804, "Shares the message with another song")
        add(43, "video000081", 801)
        self.assertEqual(self.store.delete_tracks(42, ["video000081"]), {"deleted": ["video000081"], "chat_messages": 0})
        self.assertEqual(queued(), [])
        with self.assertRaises(PlayerError):
            self.store.delete_tracks(42, ["video000082", "video000075"], True)
        self.assertIn("video000082", [track["id"] for track in self.store.tracks(42)])
        result = self.store.delete_tracks(42, ["video000082", "video000083", "video000084"], True)
        self.assertEqual((set(result["deleted"]), result["chat_messages"]), ({"video000082", "video000083", "video000084"}, 2))
        self.assertEqual(queued(), [(42, 802), (42, 803)])
        self.assertIn("video000081", [track["id"] for track in self.store.tracks(43)])
        for ids, from_chat in (([], False), ("video000071", False), ([1], False), (["video000071"], "yes")):
            with self.subTest(ids=ids), self.assertRaises(PlayerError):
                self.store.delete_tracks(42, ids, from_chat)

    def test_deleted_song_leaves_only_its_owner_library_and_history(self):
        bot.record_sent_track(43, "https://www.youtube.com/watch?v=video000071", "Artist", "video000071", self.store.path, file_id="other-owner")
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000077", "Artist", "video000071 (Official Video)", self.store.path, file_id="hidden-copy", message_id=900)
        self.play()
        playlist = self.store.create_playlist(42, "Mine")["id"]
        self.store.update_playlist(42, playlist, {"track_ids": ["video000071", "video000074"]})
        shown = next(track["id"] for track in self.store.tracks(42) if track["title"] == "video000071")
        with closing(self.store.connect()) as db, db:
            db.execute("INSERT INTO favorite_copies(chat_id,source_message_id,favorite_message_id,desired_favorite) VALUES(42,900,901,1)")
        self.assertEqual(set(self.store.delete_tracks(42, [shown])["deleted"]), {"video000071", "video000077"})
        self.assertNotIn("video000071", [track["title"] for track in self.store.tracks(42)])
        self.assertEqual(self.store.playlists(42)[0]["track_ids"], ["video000074"])
        self.assertIsNone(self.store.player_state(42)["resume"])
        self.assertFalse(self.store.listening_history(42)["items"][0]["available"])
        self.assertIn("video000071", [track["id"] for track in self.store.tracks(43)])
        with closing(self.store.connect()) as db:
            self.assertEqual(tuple(db.execute("SELECT pending_delete,desired_favorite FROM favorite_copies").fetchone()), (1, 0))
        for identity in (shown, "video000075", None):
            with self.subTest(identity=identity), self.assertRaises(PlayerError):
                self.store.delete_tracks(42, [identity])
        bot.record_sent_track(42, "https://www.youtube.com/watch?v=video000071", "Artist", "video000071", self.store.path, file_id="again")
        self.assertIn("video000071", [track["id"] for track in self.store.tracks(42)])

    def test_mix_uses_only_visible_owned_available_tracks_and_diversifies_without_mutation(self):
        self.store.favorite(42, "video000071", True)
        tracks = self.store.tracks(42)
        original = copy.deepcopy(tracks)
        mix = self.store.mix(42, seed="same", tracks=tracks)
        self.assertEqual(mix["track_ids"], self.store.mix(42, seed="same", tracks=tracks)["track_ids"])
        self.assertEqual(set(mix["track_ids"]), {"video000071", "video000073", "video000074"})
        artists = {track["id"]: track["artist"] for track in tracks}
        self.assertNotEqual(artists[mix["track_ids"][0]], artists[mix["track_ids"][1]])
        self.assertEqual(tracks, original)
        self.assertGreater(len({tuple(self.store.mix(42, seed=str(seed))["track_ids"]) for seed in range(20)}), 1)
        weighted = [self.store.mix(42, seed=str(seed), limit=1)["track_ids"][0] for seed in range(100)]
        self.assertGreater(weighted.count("video000071"), weighted.count("video000073"))
        next(track for track in tracks if track["id"] == "video000071")["supported"] = False
        self.assertNotIn("video000071", self.store.mix(42, seed="same", tracks=tracks)["track_ids"])
        self.assertEqual(self.store.mix(99)["track_ids"], [])
        for params in ({"limit": 0}, {"limit": 101}, {"limit": True}, {"seed": []}, {"seed": "x" * 65}):
            with self.subTest(params=params), self.assertRaises(PlayerError):
                self.store.mix(42, **params)

    def test_forgotten_mix_skips_songs_played_within_a_month(self):
        now = datetime(2026, 12, 30, 12, tzinfo=timezone.utc).timestamp(); self.store.clock = lambda: now
        def track(identity, **extra):
            return {"id": identity, "artist": identity, "title": identity, "added_at": "2026-12-01T00:00:00+00:00", **extra}
        tracks = [track("never"), track("old"), track("edge"), track("recent"), track("shown"), track("copy", duplicate_of="shown"), track("hidden", hidden=True)]
        with closing(self.store.connect()) as db, db:
            for identity, day, seconds in (("old", "2026-10-01", 50), ("old", "2026-11-29", 50), ("edge", "2026-11-30", 50), ("recent", "2026-10-01", 50),
                                           ("recent", "2026-12-29", 5), ("copy", "2026-12-29", 50)):
                db.execute("INSERT INTO player_daily VALUES (42,?,'A','T',?,?,0)", (identity, day, seconds))
            db.execute("INSERT INTO player_daily VALUES (99,'never','A','T','2026-12-29',50,0)")
        mix = lambda **options: self.store.mix(42, tracks=tracks, forgotten=True, **options)["track_ids"]
        self.assertEqual(set(mix(seed="same")), {"never", "old"})
        self.assertEqual(mix(seed="same"), mix(seed="same"))
        tracks[0]["added_at"] = "2026-01-01T00:00:00+00:00"
        first = [mix(seed=str(seed), limit=1)[0] for seed in range(100)]
        self.assertGreater(first.count("never"), first.count("old"))
        self.assertIn("recent", self.store.mix(42, seed="same", tracks=tracks)["track_ids"])


class FakeRecognition:
    def __init__(self):
        self.calls = []
        self.error = None
        self.closed = False

    async def recognize(self, data, mime_type, filename):
        from player.recognition import RecognitionError
        self.calls.append((data, mime_type, filename))
        if self.error:
            raise RecognitionError("unavailable", "Сервис недоступен.", 503)
        return {"matched": True, "title": "Matched song", "artist": "Matched artist", "query": "Matched artist Matched song"}

    async def close(self):
        self.closed = True


class PlayerStateApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.clock = fixtures.Clock()
        self.store = Store(root / "history.sqlite3", self.clock)
        seed(self.store)
        self.recognition = FakeRecognition()
        self.client = TestClient(TestServer(create_app(Config(fixtures.TOKEN, fixtures.ORIGIN, self.store.path, root / "cache"), store=self.store,
                                  downloader=fixtures.FakeDownloader(), catalog=fixtures.FakeCatalog(), recognition=self.recognition)))
        await self.client.start_server()
        self.headers = await self.login(42)

    async def asyncTearDown(self):
        await self.client.close()
        self.assertTrue(self.recognition.closed)
        self.directory.cleanup()

    async def login(self, user):
        response = await self.client.post("/api/auth", json={"initData": fixtures.signed_data(user, self.clock())}, headers={"Origin": fixtures.ORIGIN})
        self.assertEqual(response.status, 200)
        return {"Origin": fixtures.ORIGIN, "X-CSRF-Token": (await response.json())["csrf"], "Cookie": f"{COOKIE}={response.cookies[COOKIE].value}"}

    async def test_state_cas_conflicts_include_current_state_and_telemetry_does_not_bump_revision(self):
        state = await (await self.client.get("/api/player-state", headers=self.headers)).json()
        self.assertEqual(state["revision"], 0)
        payload = {"revision": 0, "preferences": preferences(queue=["video000071", "video000071"])}
        response = await self.client.post("/api/player-state", json=payload, headers=self.headers)
        self.assertEqual(response.status, 200)
        response = await self.client.post("/api/player-state", json=payload, headers=self.headers)
        self.assertEqual(response.status, 409)
        self.assertEqual((await response.json())["state"]["revision"], 1)
        start = await (await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=self.headers)).json()
        await self.client.post("/api/playback/event", json={"playback_id": start["playback_id"], "seq": 1, "event": "playing", "position": 10}, headers=self.headers)
        response = await self.client.get("/api/player-state", headers=self.headers)
        state = await response.json()
        self.assertEqual(state["revision"], 1)
        self.assertEqual(state["resume"]["position"], 10)
        self.assertNotIn("audio_file_id", json.dumps(state))
        stranger = await self.login(99)
        self.assertEqual((await (await self.client.get("/api/player-state", headers=stranger)).json())["revision"], 0)

    async def test_all_new_routes_preserve_auth_csrf_origin_and_parameter_limits(self):
        for path in ("/api/player-state", "/api/history", "/api/mix"):
            self.assertEqual((await self.client.get(path)).status, 401)
            self.assertEqual((await self.client.get(path, headers={**self.headers, "Sec-Fetch-Site": "cross-site"})).status, 403)
        for path in ("/api/player-state", "/api/recognize"):
            self.assertEqual((await self.client.post(path, json={}, headers={"Origin": fixtures.ORIGIN})).status, 401)
            self.assertEqual((await self.client.post(path, json={}, headers={**self.headers, "Origin": "https://other.test"})).status, 403)
            self.assertEqual((await self.client.post(path, json={}, headers={**self.headers, "X-CSRF-Token": "bad"})).status, 403)
        for path in ("/api/history?limit=0", "/api/history?limit=51", "/api/history?before=bad", "/api/mix?limit=101", "/api/mix?kind=bad", "/api/mix?limit=1.5", "/api/mix?seed=" + "x" * 65):
            self.assertEqual((await self.client.get(path, headers=self.headers)).status, 400)
        invalid = preferences(queue=["video000075"])
        self.assertEqual((await self.client.post("/api/player-state", json={"revision": 0, "preferences": invalid}, headers=self.headers)).status, 400)
        self.assertEqual((await self.client.post("/api/player-state", json={"revision": 0, "preferences": preferences(), "resume": {}}, headers=self.headers)).status, 400)

    async def test_history_and_mix_remain_readonly_and_never_expose_private_file_ids(self):
        self.assertEqual((await (await self.client.get("/api/history", headers=self.headers)).json())["items"], [])
        start = await (await self.client.post("/api/playback/start", json={"track_id": "video000071"}, headers=self.headers)).json()
        self.assertEqual((await (await self.client.get("/api/history", headers=self.headers)).json())["items"], [])
        await self.client.post("/api/playback/event", json={"playback_id": start["playback_id"], "seq": 1, "event": "playing", "position": 0}, headers=self.headers)
        history = await (await self.client.get("/api/history", headers=self.headers)).json()
        self.assertEqual(history["items"][0]["track_id"], "video000071")
        self.assertTrue(history["items"][0]["started_at"].endswith("+00:00"))
        mix = await (await self.client.get("/api/mix?seed=one", headers=self.headers)).json()
        self.assertNotIn("video000076", mix["track_ids"])
        self.assertNotIn("video000075", mix["track_ids"])
        self.assertNotIn("private-", json.dumps([history, mix]))
        self.assertEqual(self.store.stats(42, "all")["total_seconds"], 0)

    async def test_json_limit_applies_to_content_length_and_chunked_even_with_larger_audio_limit(self):
        payload = b'{"name":"' + b"x" * MAX_JSON_BYTES + b'"}'
        response = await self.client.post("/api/playlists", data=payload, headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(response.status, 413)
        async def chunks():
            yield payload[:16000]
            await asyncio.sleep(0)
            yield payload[16000:]
        response = await self.client.post("/api/playlists", data=chunks(), headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(response.status, 413)
        self.assertEqual(self.store.playlists(42), [])

    async def upload(self, data=b"fake-audio", *, extra=False):
        form = aiohttp.FormData()
        form.add_field("audio", io.BytesIO(data), filename="recording.webm", content_type="audio/webm")
        if extra:
            form.add_field("unexpected", "bad")
        return await self.client.post("/api/recognize", data=form, headers=self.headers)

    async def test_recognition_bounded_multipart_cooldown_and_errors(self):
        response = await self.upload()
        self.assertEqual(response.status, 200)
        self.assertTrue((await response.json())["matched"])
        self.assertEqual(self.recognition.calls[0], (b"fake-audio", "audio/webm", "recording.webm"))
        response = await self.upload()
        self.assertEqual(response.status, 429)
        self.assertEqual(response.headers["Retry-After"], "10")
        self.clock.advance(10)
        self.recognition.error = True
        response = await self.upload()
        self.assertEqual(response.status, 503)
        self.assertEqual((await response.json())["error"]["code"], "unavailable")
        response = await self.upload(extra=True)
        self.assertEqual(response.status, 400)
        response = await self.upload(b"")
        self.assertEqual(response.status, 400)
        response = await self.client.post("/api/recognize", json={}, headers=self.headers)
        self.assertEqual(response.status, 400)
        response = await self.upload(b"x" * (5 * 1024 * 1024 + 1))
        self.assertEqual(response.status, 413)


if __name__ == "__main__":
    unittest.main()
