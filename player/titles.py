"""Song names for the player without video packaging. Saved names stay as they are."""

import re

from bot import primary_artist, song_key

STRONG = (r"official|lyrics?|video|audio|visuali[sz]er|clip|mv|m/v|hd|hq|4k|premiere|"
          r"официальн\w*|премьер\w*|клип\w*|видео\w*|аудио\w*|текст\w*|лирика")
WEAK = r"music|new|full|трека|песни|\d{4}"
# Only brackets made of such words go away: "(Live)" or "(2012)" may tell songs apart.
BRACKETS = re.compile(rf"\s*[\[(](?=[^\])]*\b(?:{STRONG})\b)\s*(?:(?:{STRONG}|{WEAK})\b[\s,.:!-]*)+[\])]", re.IGNORECASE)
TAILS = (
    re.compile(rf"\s+\|\s[^|]*\b(?:{STRONG})\b[^|]*$", re.IGNORECASE),
    re.compile(r"\s+official\s+(?:(?:music|lyrics?)\s+)?(?:video|audio)$", re.IGNORECASE),
    re.compile(r"\s+(?:full\s*)?hd\s*(?:720|1080)?p?$", re.IGNORECASE),
    re.compile(r"(?:/(?:текст|мәтін|lyrics?|караоке))+$", re.IGNORECASE),
)
# "9. Jah Khalib": a position on an album saved as a part of the name.
POSITION = re.compile(r"^\d{1,2}\.\s+")
DASH = re.compile(r"\s+[-–—]\s+")
# Channels that publish other people's songs.
CHANNEL = re.compile(r"песни с текст\w*|lyrics?", re.IGNORECASE)

# Hour-long uploads of many songs: fine to play on purpose, wrong in a mix.
COMPILATION = re.compile(
    r"\b(?:топ|top)[\s-]*\d+\b|\bлучшие\s+(?:песни|треки|хиты)|\bсборник\b|\bвсе\s+(?:песни|треки)\b|"
    r"\b(?:полный\s+альбом|full\s+album)\b|\bbest\s+(?:songs?|of)\b|\bgreatest\s+hits\b|\b\d+\s+(?:best\s+)?songs?\b", re.IGNORECASE)


def name_key(name):
    return " ".join(re.sub(r"[^\w]+", " ", primary_artist(name)).casefold().split())


def clean_title(title):
    result = BRACKETS.sub("", title)
    for tail in TAILS:
        result = tail.sub("", result)
    result = " ".join(result.split())
    if result != title and len(result) > 2 and result[0] == result[-1] and result[0] in "'\"":
        result = result[1:-1]
    return result or title


def display_name(artist, title, known):
    """Return the performer and title; another performer is trusted only when the library has them."""
    title = clean_title(title)
    parts = DASH.split(title, maxsplit=1)
    if len(parts) != 2 or not all(parts):
        return artist, title
    left, right = parts
    lead, current = name_key(left), name_key(artist)
    if lead and lead == current:
        return (left if len(left) > len(artist) else artist), right
    if current and name_key(right) == current:
        return artist, left
    if lead in known or CHANNEL.fullmatch(artist.strip()):
        return left, right
    return artist, title


def clean_tracks(tracks):
    """Rename library tracks in place and move a corrected performer to their own artist."""
    known = {name_key(track["performer"]) for track in tracks if not DASH.search(track["title"])} - {""}
    groups = {name_key(track["artist"]): track["artist"] for track in tracks}
    for track in tracks:
        before = track["performer"]
        performer = POSITION.sub("", before)
        if name_key(performer) not in known:
            performer = before
        track["performer"], track["title"] = display_name(performer, track["title"], known)
        key = name_key(track["performer"])
        if key != name_key(before):
            track["artist"] = groups.get(key) or primary_artist(track["performer"])


def mark_duplicates(tracks, original_performers):
    """Point repeated songs to one shown copy; the others stay playable from playlists and history."""
    shown = {}
    # A favorite copy wins, then one whose performer was saved correctly.
    for track in sorted(tracks, key=lambda item: (not item["favorite"], item["performer"] != original_performers[item["id"]])):
        key = song_key(track["performer"], track["title"])
        if key and shown.setdefault(key, track["id"]) != track["id"]:
            track["duplicate_of"] = shown[key]
