"""Song lyrics from LRCLIB, matched by name and by the length of the saved audio."""

import asyncio
import json
import re

import aiohttp

import bot
from .music_search import VARIANT, matches
from .store import PlayerError

URL = "https://lrclib.net/api/search"
MAX_BYTES = 4_000_000
MAX_LINES = 1000
# A larger difference means another edit of the song, so its timing would drift.
SYNC_TOLERANCE = 3
STAMP = re.compile(r"\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\]")
BRACKETS = re.compile(r"\s*(?:\([^)]*\)|\[[^\]]*\])|\s+(?:feat|ft)\.?\s.*$", re.IGNORECASE)


def clean_title(title):
    return BRACKETS.sub("", title).strip() or title


def parse_synced(text):
    lines = []
    for raw in text.splitlines():
        stamps = STAMP.findall(raw)
        words = re.sub(r"<[\d:.]+>", "", STAMP.sub("", raw)).strip()
        lines += [{"time": round(int(minutes) * 60 + float(seconds), 2), "text": words} for minutes, seconds in stamps]
    lines.sort(key=lambda line: line["time"])
    while lines and not lines[-1]["text"]:
        lines.pop()
    return lines[:MAX_LINES]


def choose(entries, artist, title, duration):
    """Return (lines, synced); timing is kept only when the audio length agrees."""
    wanted, variant = clean_title(title), bool(VARIANT.search(title))
    found = []
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        name, performer = entry.get("trackName"), entry.get("artistName")
        if not isinstance(name, str) or not isinstance(performer, str) or bool(VARIANT.search(name)) != variant:
            continue
        candidate = clean_title(name)
        if not (matches(artist, performer) and matches(wanted, candidate) and matches(candidate, wanted)):
            continue
        length = entry.get("duration")
        known = duration and isinstance(length, (int, float))
        difference = abs(length - duration) if known else float("inf")
        synced = parse_synced(entry.get("syncedLyrics") or "")
        plain = [{"time": None, "text": line.strip()} for line in (entry.get("plainLyrics") or "").strip().splitlines()]
        if synced and difference <= SYNC_TOLERANCE:
            found.append((0, difference, len(found), synced))
        elif plain or synced:
            found.append((1, difference, len(found), plain[:MAX_LINES] or [{**line, "time": None} for line in synced]))
    if not found:
        return [], False
    best = min(found, key=lambda item: item[:3])
    return best[3], best[0] == 0


class LyricsProvider:
    def __init__(self, client):
        self.client, self.slots = client, asyncio.Semaphore(4)

    async def _search(self, params):
        async with self.client.get(URL, params=params, headers={"User-Agent": "music-player/1.0"},
                                   timeout=aiohttp.ClientTimeout(total=12)) as response:
            response.raise_for_status()
            raw = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                raw.extend(chunk)
                if len(raw) > MAX_BYTES:
                    raise ValueError("Lyrics response is too large")
        return json.loads(raw)

    async def find(self, artist, title, duration):
        artist = bot.primary_artist(artist)
        name = clean_title(title)
        try:
            async with self.slots:
                for params in ({"artist_name": artist, "track_name": name}, {"q": f"{artist} {name}"}):
                    lines, synced = choose(await self._search(params), artist, title, duration)
                    if lines:
                        break
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
            raise PlayerError(502, "lyrics_unavailable", "Сервис текстов не отвечает. Попробуйте позже.") from None
        return lines, synced
