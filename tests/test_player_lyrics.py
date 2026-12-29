import asyncio
import tempfile
import unittest
from pathlib import Path

import aiohttp

from player.lyrics import LyricsProvider, choose, parse_synced
from player.store import LYRICS_RETRY_SECONDS, PlayerError, Store


def entry(artist="Miyagi", title="Captain", duration=214, synced="[00:01.50] one\n[00:03.00] two", plain="one\ntwo", **extra):
    return {"artistName": artist, "trackName": title, "duration": duration, "syncedLyrics": synced, "plainLyrics": plain, **extra}


class LyricsTests(unittest.IsolatedAsyncioTestCase):
    def test_parse_repeated_stamps_metadata_word_timing_and_gaps(self):
        self.assertEqual(parse_synced("[ar:X]\n[00:10.00][01:05.5] chorus\n[00:05] <00:05.10>one <00:05.50>word\n[00:07.00]\n[02:00.00]"), [
            {"time": 5, "text": "one word"}, {"time": 7, "text": ""},
            {"time": 10, "text": "chorus"}, {"time": 65.5, "text": "chorus"},
        ])

    def test_timing_needs_the_same_length_and_nearest_version_wins(self):
        lines, synced = choose([entry(duration=212, plain="far", synced="[00:01.00] far"), entry(duration=214)], "Miyagi", "Captain", 214.4)
        self.assertTrue(synced)
        self.assertEqual(lines[0], {"time": 1.5, "text": "one"})
        for duration in (240, None):
            lines, synced = choose([entry()], "Miyagi", "Captain", duration)
            self.assertFalse(synced)
            self.assertEqual(lines, [{"time": None, "text": "one"}, {"time": None, "text": "two"}])

    def test_other_songs_artists_and_remixes_are_rejected(self):
        for wrong in (entry(title="Captain America"), entry(artist="Other"), entry(title="Captain (Remix)"),
                      entry(synced=None, plain=None), entry(title=None), "junk"):
            self.assertEqual(choose([wrong], "Miyagi", "Captain", 214), ([], False))
        self.assertEqual(choose({"error": 1}, "Miyagi", "Captain", 214), ([], False))
        self.assertTrue(choose([entry("Скриптонит", "Положение")], "Скриптонит", "Polozhenie (feat. X)", 214)[1])

    async def test_provider_falls_back_to_text_query_and_hides_failures(self):
        provider, calls = LyricsProvider(None), []

        async def search(params):
            calls.append(params)
            return [entry()] if "q" in params else []

        provider._search = search
        self.assertTrue((await provider.find("Miyagi", "Captain", 214))[1])
        self.assertEqual(calls, [{"artist_name": "Miyagi", "track_name": "Captain"}, {"q": "Miyagi Captain"}])
        for error in (aiohttp.ClientError("secret"), asyncio.TimeoutError(), ValueError("json")):
            async def fail(params):
                raise error
            provider._search = fail
            with self.assertRaises(PlayerError) as raised:
                await provider.find("Miyagi", "Captain", 214)
            self.assertEqual((raised.exception.status, raised.exception.code), (502, "lyrics_unavailable"))

    def test_store_keeps_lyrics_and_retries_missing_ones_later(self):
        with tempfile.TemporaryDirectory() as directory:
            now = [1000.0]
            store = Store(Path(directory) / "db.sqlite3", lambda: now[0])
            self.assertIsNone(store.lyrics("video000001"))
            store.save_lyrics("video000001", [{"time": 1, "text": "строка"}], True)
            store.save_lyrics("video000002", [], False)
            self.assertEqual(store.lyrics("video000002"), {"lines": [], "synced": False})
            now[0] += LYRICS_RETRY_SECONDS + 1
            self.assertIsNone(store.lyrics("video000002"))
            self.assertEqual(store.lyrics("video000001"), {"lines": [{"time": 1, "text": "строка"}], "synced": True})


if __name__ == "__main__":
    unittest.main()
