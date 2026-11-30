"""Import bounded playlist metadata exports; audio is matched separately by the user."""

import csv
import io
import json
import re
from pathlib import PurePath

from .store import PlayerError

MAX_EXPORT_BYTES = 1024 * 1024
MAX_PLAYLISTS = 25
MAX_TRACKS = 500
MAX_TOTAL_TRACKS = 1000
TITLE_KEYS = {"name", "title", "track", "trackname", "track name", "track_name", "track title", "название", "название трека", "песня"}
ARTIST_KEYS = {"artist", "artists", "artistname", "artist name", "artist_name", "artist names", "artist name(s)", "исполнитель", "исполнители"}


def invalid(message="Загрузи CSV, TXT или JSON со списком «Исполнитель — Песня»."):
    raise PlayerError(400, "invalid_export", message)


def clean(value, limit):
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if len(value) > limit or any(ord(char) < 32 and char not in "\t\r\n" for char in value):
        invalid("Слишком длинное название или недопустимые символы в списке песен.")
    return " ".join(value.split())


def record(value):
    if not isinstance(value, dict):
        return None
    if isinstance(value.get("track"), dict):
        value = value["track"]
    if isinstance(value.get("attributes"), dict):
        value = value["attributes"]
    title = value.get("trackName") or value.get("title") or value.get("name") or value.get("track")
    artist = value.get("artistName") or value.get("artist") or value.get("artists")
    if isinstance(artist, list):
        names = [item.get("name") if isinstance(item, dict) else item for item in artist]
        artist = ", ".join(item for item in names if isinstance(item, str))
    title, artist = clean(title, 500), clean(artist, 256)
    if not title or not artist:
        return None
    return {"title": title, "artist": artist, "query": f"{artist} {title}"[:150]}


def playlist(name, values):
    if not isinstance(values, list):
        invalid()
    if len(values) > MAX_TRACKS:
        invalid(f"В одном плейлисте можно перенести до {MAX_TRACKS} записей. Раздели список на части.")
    tracks, seen, omitted, duplicates = [], set(), 0, 0
    for value in values:
        item = record(value)
        if item is None:
            omitted += 1
            continue
        identity = (item["artist"].casefold(), item["title"].casefold())
        if identity in seen:
            duplicates += 1
            continue
        seen.add(identity)
        tracks.append(item)
    return {"name": clean(name, 100) or "Перенесённая музыка", "tracks": tracks,
            "source_count": len(values), "omitted": omitted, "duplicates": duplicates}


def json_playlists(value, name):
    if isinstance(value, dict) and "playlists" in value:
        values = value["playlists"]
        if not isinstance(values, list) or not 1 <= len(values) <= MAX_PLAYLISTS:
            invalid(f"Выбери файл с 1–{MAX_PLAYLISTS} плейлистами.")
        result = []
        for item in values:
            if not isinstance(item, dict):
                invalid()
            tracks = item.get("items", item.get("tracks"))
            if isinstance(tracks, dict):
                tracks = tracks.get("items")
            result.append(playlist(item.get("name") or name, tracks))
        return result
    if isinstance(value, dict):
        rows = value.get("tracks", value.get("items", value.get("data")))
        if isinstance(rows, dict):
            rows = rows.get("items")
        return [playlist(value.get("name") or name, rows)]
    if isinstance(value, list):
        return [playlist(name, value)]
    invalid()


def text_playlists(text, name):
    first = next((line for line in text.splitlines() if line.strip()), "")
    if re.match(r"^(?:https?://|spotify:|www\.|(?:open\.spotify\.com|music\.yandex\.[a-z]+|music\.apple\.com)/)", first.strip(), re.I):
        invalid("Для переноса нужен файл со списком песен, а не ссылка. Spotify: JSON из «Скачать данные»; Apple Music: экспорт плейлиста TXT; Яндекс Музыка и другие: CSV/TXT или строки «Исполнитель — Песня».")
    delimiter = max(("\t", ";", ","), key=first.count)
    rows = list(csv.reader(io.StringIO(text), delimiter=delimiter))
    rows = [row for row in rows if any(cell.strip() for cell in row)]
    if not rows:
        invalid("Список песен пуст.")
    columns = [cell.strip().casefold().lstrip("\ufeff") for cell in rows[0]]
    title_column = next((index for index, column in enumerate(columns) if column in TITLE_KEYS), None)
    artist_column = next((index for index, column in enumerate(columns) if column in ARTIST_KEYS), None)
    if title_column is not None and artist_column is not None:
        values = [{"title": row[title_column] if len(row) > title_column else "", "artist": row[artist_column] if len(row) > artist_column else ""} for row in rows[1:]]
    else:
        values = []
        for line in text.splitlines():
            if not line.strip():
                continue
            parts = re.split(r"\s+[—–-]\s+", line.strip(), maxsplit=1)
            if len(parts) != 2:
                invalid("Для TXT укажи по одной песне в строке: Исполнитель — Название. Для CSV нужны столбцы Title/Name и Artist.")
            values.append({"artist": parts[0], "title": parts[1]})
    return [playlist(name, values)]


def parse_export(raw, filename="Перенесённая музыка"):
    if not isinstance(raw, bytes) or not raw or len(raw) > MAX_EXPORT_BYTES:
        invalid("Выбери непустой файл размером до 1 МБ.")
    try:
        text = raw.decode("utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    except UnicodeError:
        invalid("Не удалось прочитать файл. Используй UTF-8 или экспорт Apple Music в UTF-16.")
    name = clean(PurePath(str(filename).replace("\\", "/")).stem, 100) or "Перенесённая музыка"
    try:
        result = json_playlists(json.loads(text), name) if text.lstrip().startswith(("{", "[")) else text_playlists(text, name)
    except (json.JSONDecodeError, csv.Error, RecursionError):
        invalid("Не удалось прочитать список. Проверь формат JSON, CSV или TXT.")
    if sum(item["source_count"] for item in result) > MAX_TOTAL_TRACKS:
        invalid(f"В файле можно обработать до {MAX_TOTAL_TRACKS} записей. Раздели экспорт на части.")
    if not any(item["tracks"] for item in result):
        invalid("Не найдено песен с названием и исполнителем. Проверь столбцы файла.")
    return {"playlists": result, "limits": {"bytes": MAX_EXPORT_BYTES, "playlists": MAX_PLAYLISTS, "tracks": MAX_TRACKS, "total_tracks": MAX_TOTAL_TRACKS}}


def append_tracks(store, user_id, playlist_id, track_ids):
    """Append atomically; an import never replaces a concurrently edited playlist."""
    from contextlib import closing

    if (not isinstance(track_ids, list) or not 1 <= len(track_ids) <= MAX_TRACKS
            or any(not isinstance(track, str) for track in track_ids)):
        invalid("Выбери от 1 до 500 песен из библиотеки.")
    owned_ids = {track["id"] for track in store.tracks(user_id)}
    if any(track not in owned_ids for track in track_ids):
        raise PlayerError(404, "not_found", "Песня не найдена в вашей библиотеке.")
    with closing(store.connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT name FROM player_playlists WHERE id=? AND user_id=?", (playlist_id, user_id)).fetchone()
        if row is None:
            raise PlayerError(404, "not_found", "Плейлист не найден. Создай новый для переноса.")
        existing = [row[0] for row in db.execute("SELECT track_id FROM player_playlist_items WHERE playlist_id=? ORDER BY position", (playlist_id,))]
        additions = list(dict.fromkeys(track for track in track_ids if track not in existing))
        if len(existing) + len(additions) > MAX_TRACKS:
            invalid("В плейлисте может быть до 500 разных песен.")
        # Existing positions are not rewritten; concurrent appends serialize here.
        offset = db.execute("SELECT COALESCE(MAX(position),-1)+1 FROM player_playlist_items WHERE playlist_id=?", (playlist_id,)).fetchone()[0]
        db.executemany("INSERT INTO player_playlist_items VALUES(?,?,?)", ((playlist_id, track, offset + index) for index, track in enumerate(additions)))
        db.execute("UPDATE player_playlists SET updated=? WHERE id=? AND user_id=?", (store.clock(), playlist_id, user_id))
    return {"id": playlist_id, "name": row["name"], "track_ids": existing + additions}
