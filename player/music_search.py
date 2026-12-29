"""YouTube Music song search and merging with ordinary YouTube results."""

import re
import unicodedata
from difflib import SequenceMatcher

import bot

URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false"
SONGS_ONLY = "EgWKAQIIAWoKEAkQBRAKEAMQBA=="
CLIENT = {"clientName": "WEB_REMIX", "clientVersion": "1.20260801.01.00", "hl": "ru", "gl": "KZ"}
VARIANT = re.compile(
    r"\b(?:karaoke|караоке|cover|кавер|remix|ремикс|slowed|reverb|spee?d\s*up|sped\s*up|nightcore|live|lyrics?"
    r"|текст|минус|минусовка|instrumental|reaction|реакция|bass\s*boosted|8d|ai"
    r"|made\s+popular\s+by|originally\s+performed|tribute|(?:vocal|backing)\s+version)\b", re.IGNORECASE,
)
LETTERS = {
    **dict(zip("абвгдезийклмнопрстуфыэіқңғәөұүһ", "abvgdeziiklmnoprstufieikngaouuh")),
    "ё": "e", "ж": "j", "х": "h", "ц": "ts", "ч": "kh", "ш": "sh", "щ": "sh", "ъ": "", "ь": "", "ю": "iu", "я": "ia",
    "y": "i", "q": "k", "c": "k", "w": "v", "x": "ks",
}


def words(value):
    """Lowercase words with Cyrillic and Latin spellings folded together."""
    text = unicodedata.normalize("NFC", value).casefold()
    text = "".join(LETTERS.get(char, char) for char in text.replace("ph", "f").replace("zh", "j"))
    return re.findall(r"\w+", text)


def matches(query, text):
    candidates = words(text)
    return all(
        any(candidate.startswith(word) or SequenceMatcher(None, word, candidate).ratio() >= 0.7
            for candidate in candidates)
        for word in words(query)
    )


def _find(value, key):
    if isinstance(value, dict):
        for name, child in value.items():
            if name == key:
                yield child
            else:
                yield from _find(child, key)
    elif isinstance(value, list):
        for child in value:
            yield from _find(child, key)


def parse_songs(data):
    songs = []
    for row in _find(data, "musicResponsiveListItemRenderer"):
        try:
            identity = row["playlistItemData"]["videoId"]
            title, details = (
                [run["text"] for run in column["musicResponsiveListItemFlexColumnRenderer"]["text"]["runs"]]
                for column in row["flexColumns"][:2]
            )
        except (KeyError, TypeError, ValueError):
            continue
        if not isinstance(identity, str) or not bot.VIDEO_ID.fullmatch(identity) or " • " not in details:
            continue
        artists = [text for text in details[:details.index(" • ")] if text.strip() not in {"и", "&", ","}]
        length = re.fullmatch(r"(?:(\d+):)?(\d+):(\d\d)", details[-1])
        songs.append({
            "url": f"https://www.youtube.com/watch?v={identity}", "title": "".join(title), "artist": ", ".join(artists),
            "duration_seconds": sum(int(part or 0) * size for part, size in zip(length.groups(), (3600, 60, 1))) if length else None,
        })
    return songs


async def search_songs(session, query):
    payload = {"context": {"client": CLIENT}, "query": query, "params": SONGS_ONLY}
    async with session.post(URL, json=payload, headers={"Origin": "https://music.youtube.com"}) as response:
        response.raise_for_status()
        return parse_songs(await response.json())


def merge(query, songs, videos, max_duration, limit=10):
    """Matching songs first, then videos with covers and karaoke last, then loose matches."""
    strong = [song for song in songs if matches(query, f"{song['artist']} {song['title']}")]
    loose = [song for song in songs if song not in strong]
    if VARIANT.search(query):
        originals, variants = videos, []
        # YouTube ranks an explicitly requested remix or cover better than the song catalog.
        strong.sort(key=lambda song: not VARIANT.search(song["title"]))
        if not any(VARIANT.search(song["title"]) for song in strong):
            strong, loose = [], strong + loose
    else:
        originals = [video for video in videos if not VARIANT.search(video["title"])]
        variants = [song for song in strong if VARIANT.search(f"{song['artist']} {song['title']}")]
        strong = [song for song in strong if song not in variants]
        variants += [video for video in videos if VARIANT.search(video["title"])]
    results, seen = [], set()
    for entry in strong[:6] + originals + variants + loose:
        key = entry.get("key") or bot.song_key(entry["artist"], entry["title"])
        duration = entry.get("duration_seconds")
        if entry["url"] in seen or (key and key in seen) or (duration and duration > max_duration):
            continue
        seen.update({entry["url"], key})
        results.append(entry)
    return results[:limit]
