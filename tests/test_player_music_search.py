import unittest

from player.music_search import matches, merge, parse_songs


def item(identity, title, artist="", duration=180, key=None):
    entry = {"url": f"https://www.youtube.com/watch?v={identity}", "title": title, "artist": artist, "duration_seconds": duration}
    return {**entry, "key": key} if key else entry


def row(identity, title, *details):
    column = lambda runs: {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": text} for text in runs]}}}
    return {"musicResponsiveListItemRenderer": {
        "playlistItemData": {"videoId": identity}, "flexColumns": [column([title]), column(details)]}}


class MusicSearchTests(unittest.TestCase):
    def test_parse_reads_artists_and_duration_and_skips_broken_rows(self):
        data = {"contents": [
            row("GoKC-wmKPlA", "Janyma kel", "Shiza", " и ", "Other", " • ", "Album", " • ", "2:45"),
            row("5-MahtpxqBQ", "Long", "Artist", " • ", "Album", " • ", "1:02:03"),
            row("bad", "Title", "Artist", " • ", "Album"),
            {"musicResponsiveListItemRenderer": {"flexColumns": []}},
        ]}
        songs = parse_songs(data)
        self.assertEqual([(s["artist"], s["title"], s["duration_seconds"]) for s in songs],
                         [("Shiza, Other", "Janyma kel", 165), ("Artist", "Long", 3723)])
        self.assertEqual(parse_songs({}), [])

    def test_matching_ignores_spelling_script_and_order(self):
        self.assertTrue(matches("мияги капитан", "Miyagi Captain"))
        self.assertTrue(matches("captain miyagi", "Miyagi Captain"))
        self.assertTrue(matches("blinding ligts", "The Weeknd Blinding Lights"))
        self.assertTrue(matches("макан асфальт 8", "MACAN ASPHALT 8"))
        self.assertTrue(matches("хабиб жаным", "Habib Zhanym"))
        self.assertFalse(matches("хабиб ягода малинка", "Ягода Ягодка"))

    def test_merge_prefers_original_drops_duplicates_and_long_videos(self):
        songs = [item("aaaaaaaaaaa", "Комета", "JONY"), item("bbbbbbbbbbb", "LETO", "JONY")]
        videos = [item("ccccccccccc", "JONY - Комета (Караоке)"), item("ddddddddddd", "JONY - Комета", key="jony|комета"),
                  item("eeeeeeeeeee", "JONY - Комета концерт"), item("fffffffffff", "JONY 2 часа", duration=7200)]
        self.assertEqual([r["url"][-1] for r in merge("jony комета", songs, videos, 1200)], ["a", "e", "c", "b"])

    def test_requested_remix_stays_first(self):
        songs = [item("aaaaaaaaaaa", "Комета", "JONY")]
        videos = [item("ccccccccccc", "JONY - Комета (Remix)")]
        self.assertEqual([r["url"][-1] for r in merge("jony комета remix", songs, videos, 1200)], ["c", "a"])


if __name__ == "__main__":
    unittest.main()
