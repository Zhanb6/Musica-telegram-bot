"""Additive playback data, independent of download/favorite history."""

import hashlib
import json
import math
import secrets
import sqlite3
import time
import unicodedata
from contextlib import closing
from datetime import datetime, timedelta, timezone

from bot import history_connection, library_groups, primary_artist


class PlayerError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status, self.code, self.message = status, code, message
        super().__init__(message)


class Store:
    def __init__(self, path, clock=time.time):
        self.path, self.clock = path, clock
        with closing(history_connection(path)):
            pass
        with closing(self.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS player_sessions (
                    digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL, user_json TEXT NOT NULL,
                    csrf TEXT NOT NULL, expires REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS player_playbacks (
                    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, track_id TEXT NOT NULL,
                    artist TEXT NOT NULL, title TEXT NOT NULL, duration REAL,
                    position REAL NOT NULL DEFAULT 0, last_at REAL NOT NULL,
                    playing INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0,
                    total REAL NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS player_active (
                    user_id INTEGER PRIMARY KEY, playback_id TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS player_events (
                    playback_id TEXT NOT NULL, seq INTEGER NOT NULL, fingerprint TEXT NOT NULL,
                    response TEXT NOT NULL, PRIMARY KEY (playback_id, seq));
                CREATE TABLE IF NOT EXISTS player_daily (
                    user_id INTEGER NOT NULL, track_id TEXT NOT NULL, artist TEXT NOT NULL,
                    title TEXT NOT NULL, day TEXT NOT NULL, seconds REAL NOT NULL,
                    updated REAL NOT NULL,
                    PRIMARY KEY (user_id, track_id, artist, title, day));
                CREATE INDEX IF NOT EXISTS player_daily_user_day ON player_daily(user_id, day);
                CREATE TABLE IF NOT EXISTS player_playlists (
                    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,
                    created REAL NOT NULL, updated REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS player_playlist_items (
                    playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, position INTEGER NOT NULL,
                    PRIMARY KEY (playlist_id, track_id));
                CREATE TABLE IF NOT EXISTS player_hidden_tracks (
                    user_id INTEGER NOT NULL, track_id TEXT NOT NULL,
                    hidden INTEGER NOT NULL CHECK (hidden IN (0, 1)),
                    PRIMARY KEY (user_id, track_id));
            """)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def login(self, user: dict, existing_token: str = ""):
        with closing(self.connect()) as db, db:
            now = self.clock()
            db.execute("DELETE FROM player_sessions WHERE expires <= ?", (now,))
            if isinstance(existing_token, str) and len(existing_token) == 64:
                digest = hashlib.sha256(existing_token.encode()).hexdigest()
                session = db.execute(
                    "SELECT csrf FROM player_sessions WHERE digest=? AND user_id=? AND expires>?",
                    (digest, user["id"], now),
                ).fetchone()
                if session:
                    db.execute("UPDATE player_sessions SET user_json=?,expires=? WHERE digest=?", (
                        json.dumps(user), now + 12 * 3600, digest,
                    ))
                    return existing_token, session["csrf"]
            token, csrf = secrets.token_hex(32), secrets.token_hex(32)
            db.execute("INSERT INTO player_sessions VALUES (?, ?, ?, ?, ?)", (
                hashlib.sha256(token.encode()).hexdigest(), user["id"], json.dumps(user), csrf,
                now + 12 * 3600,
            ))
        return token, csrf

    def session(self, token: str):
        if not isinstance(token, str) or len(token) != 64:
            raise PlayerError(401, "unauthorized", "Откройте плеер через Telegram.")
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM player_sessions WHERE digest=? AND expires>?", (
                hashlib.sha256(token.encode()).hexdigest(), self.clock(),
            )).fetchone()
        if row is None:
            raise PlayerError(401, "unauthorized", "Сессия закончилась. Откройте плеер заново.")
        return dict(row)

    def tracks(self, user_id: int):
        result = [{"id": track["video_id"], "title": track["title"], "artist": artist,
                   "performer": track["artist"], "audio_file_id": track["audio_file_id"]}
                for artist, tracks in library_groups(user_id, self.path)
                for track in tracks if track["audio_file_id"]]
        with closing(self.connect()) as db:
            rows = db.execute("SELECT video_id,song_key,favorite,sent_at FROM sent_tracks WHERE chat_id=?", (user_id,)).fetchall()
            hidden_ids = {row[0] for row in db.execute("SELECT track_id FROM player_hidden_tracks WHERE user_id=? AND hidden=1", (user_id,))}
        metadata = {row["video_id"]: row for row in rows}
        favorite_keys = {row["song_key"] for row in rows if row["favorite"] and row["song_key"]}
        for track in result:
            row = metadata[track["id"]]
            track["favorite"] = bool(row["favorite"] or row["song_key"] in favorite_keys)
            track["hidden"] = track["id"] in hidden_ids
            try:
                track["added_at"] = datetime.fromisoformat(row["sent_at"]).replace(tzinfo=timezone.utc).isoformat()
            except (ValueError, TypeError):
                track["added_at"] = None
        return result

    def track(self, user_id: int, track_id: str):
        result = next((track for track in self.tracks(user_id) if track["id"] == track_id), None)
        if result is None:
            raise PlayerError(404, "not_found", "Эта песня не найдена в вашей MP3-библиотеке.")
        return result

    def visibility(self, user_id: int, track_id: str, hidden: bool):
        if not isinstance(track_id, str) or type(hidden) is not bool:
            raise PlayerError(400, "invalid_visibility", "Выберите песню и состояние скрытия.")
        self.track(user_id, track_id)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM sent_tracks WHERE chat_id=? AND video_id=? AND audio_file_id IS NOT NULL",
                          (user_id, track_id)).fetchone() is None:
                raise PlayerError(404, "not_found", "Песня не найдена в вашей MP3-библиотеке.")
            db.execute("INSERT INTO player_hidden_tracks(user_id,track_id,hidden) VALUES(?,?,?) "
                       "ON CONFLICT(user_id,track_id) DO UPDATE SET hidden=excluded.hidden",
                       (user_id, track_id, int(hidden)))
        return {"track_id": track_id, "hidden": hidden}

    def artist_topics(self, user_id: int, artists: set[str]):
        """Join owned library group names to saved topic keys, including legacy aliases."""
        def normalize(value):
            return unicodedata.normalize("NFKC", value).casefold()
        with closing(self.connect()) as db:
            rows = db.execute("SELECT artist_key,message_thread_id FROM artist_topics WHERE chat_id=?", (user_id,)).fetchall()
        candidates = {}
        for row in rows:
            key, thread_id = row["artist_key"], row["message_thread_id"]
            if (not isinstance(key, str) or normalize(key).strip() in {"__misc__", "__favorites__"}
                    or type(thread_id) is not int or thread_id <= 0):
                continue
            for priority, candidate in enumerate((key, normalize(key), normalize(primary_artist(key)))):
                value = (priority, key, thread_id)
                if candidate not in candidates or value < candidates[candidate]:
                    candidates[candidate] = value
        result = []
        for artist in sorted(artists, key=str.casefold):
            key = normalize(primary_artist(artist))
            if key in candidates:
                result.append({"artist": artist, "thread_id": candidates[key][2]})
        return result

    def favorites(self, user_id: int):
        return [track["id"] for track in self.tracks(user_id) if track["favorite"]]

    def favorite(self, user_id: int, track_id: str, enabled: bool):
        if not isinstance(track_id, str) or type(enabled) is not bool:
            raise PlayerError(400, "invalid_favorite", "Выберите песню и состояние избранного.")
        self.track(user_id, track_id)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT song_key FROM sent_tracks WHERE chat_id=? AND video_id=? AND audio_file_id IS NOT NULL", (user_id, track_id)).fetchone()
            if row is None:
                raise PlayerError(404, "not_found", "Песня не найдена в вашей MP3-библиотеке.")
            condition = "chat_id=? AND (video_id=? OR (song_key<>'' AND song_key=?))"
            params = (user_id, track_id, row["song_key"])
            db.execute(f"UPDATE sent_tracks SET favorite=? WHERE {condition}", (int(enabled), *params))
            if not enabled:
                db.execute(f"UPDATE favorite_copies SET pending_delete=1 WHERE chat_id=? AND source_message_id IN "
                           f"(SELECT message_id FROM sent_tracks WHERE {condition})", (user_id, *params))
        # The bot's existing reconciliation worker creates/removes Telegram copies.
        return self.favorites(user_id)

    @staticmethod
    def playlist_name(value):
        if not isinstance(value, str) or not 1 <= len(value.strip()) <= 100 or any(ord(c) < 32 for c in value):
            raise PlayerError(400, "invalid_playlist", "Название плейлиста должно содержать от 1 до 100 символов.")
        return value.strip()

    def playlists(self, user_id: int):
        with closing(self.connect()) as db:
            rows = db.execute("SELECT id,name FROM player_playlists WHERE user_id=? ORDER BY created,id", (user_id,)).fetchall()
            items = db.execute("SELECT i.playlist_id,i.track_id FROM player_playlist_items i JOIN player_playlists p "
                               "ON p.id=i.playlist_id WHERE p.user_id=? ORDER BY i.position", (user_id,)).fetchall()
        result = {row["id"]: {"id": row["id"], "name": row["name"], "track_ids": []} for row in rows}
        for row in items:
            result[row["playlist_id"]]["track_ids"].append(row["track_id"])
        return list(result.values())

    def create_playlist(self, user_id: int, name):
        name = self.playlist_name(name)
        playlist_id = secrets.token_hex(16)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT COUNT(*) FROM player_playlists WHERE user_id=?", (user_id,)).fetchone()[0] >= 100:
                raise PlayerError(400, "playlist_limit", "Можно создать до 100 плейлистов.")
            db.execute("INSERT INTO player_playlists VALUES (?,?,?,?,?)", (playlist_id, user_id, name, self.clock(), self.clock()))
        return {"id": playlist_id, "name": name, "track_ids": []}

    def update_playlist(self, user_id: int, playlist_id: str, data: dict):
        owned = next((playlist for playlist in self.playlists(user_id) if playlist["id"] == playlist_id), None)
        if owned is None:
            raise PlayerError(404, "not_found", "Плейлист не найден.")
        if not data or set(data) - {"name", "track_ids"}:
            raise PlayerError(400, "invalid_playlist", "Передайте название или список песен.")
        name = self.playlist_name(data["name"]) if "name" in data else owned["name"]
        tracks = data.get("track_ids", owned["track_ids"])
        if (not isinstance(tracks, list) or len(tracks) > 500 or any(not isinstance(track, str) for track in tracks)
                or len(set(tracks)) != len(tracks)):
            raise PlayerError(400, "invalid_playlist", "В плейлисте должно быть до 500 разных песен.")
        library_ids = {track["id"] for track in self.tracks(user_id)}
        if any(track not in library_ids for track in tracks):
            raise PlayerError(404, "not_found", "Одна из песен не найдена в вашей MP3-библиотеке.")
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM player_playlists WHERE id=? AND user_id=?", (playlist_id, user_id)).fetchone():
                raise PlayerError(404, "not_found", "Плейлист не найден.")
            db.execute("UPDATE player_playlists SET name=?,updated=? WHERE id=? AND user_id=?", (name, self.clock(), playlist_id, user_id))
            db.execute("DELETE FROM player_playlist_items WHERE playlist_id=?", (playlist_id,))
            db.executemany("INSERT INTO player_playlist_items VALUES (?,?,?)", ((playlist_id, track, index) for index, track in enumerate(tracks)))
        return {"id": playlist_id, "name": name, "track_ids": tracks}

    def delete_playlist(self, user_id: int, playlist_id: str):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM player_playlists WHERE id=? AND user_id=?", (playlist_id, user_id)).fetchone():
                raise PlayerError(404, "not_found", "Плейлист не найден.")
            db.execute("DELETE FROM player_playlist_items WHERE playlist_id=?", (playlist_id,))
            db.execute("DELETE FROM player_playlists WHERE id=? AND user_id=?", (playlist_id, user_id))

    def start(self, user_id: int, track: dict, duration: float | None):
        playback_id = secrets.token_hex(16)
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM player_events WHERE playback_id IN (SELECT id FROM player_playbacks WHERE user_id=?)", (user_id,))
            db.execute("DELETE FROM player_playbacks WHERE user_id=?", (user_id,))
            db.execute("INSERT INTO player_playbacks (id,user_id,track_id,artist,title,duration,last_at) VALUES (?,?,?,?,?,?,?)", (
                playback_id, user_id, track["id"], track["artist"], track["title"], duration, self.clock(),
            ))
            db.execute("INSERT INTO player_active VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET playback_id=excluded.playback_id", (
                user_id, playback_id,
            ))
        return {"playback_id": playback_id, "seq": 0}

    def event(self, user_id: int, data: dict):
        seq, position, event = data.get("seq"), data.get("position"), data.get("event")
        if (type(seq) is not int or not 1 <= seq <= 2**31
                or type(position) not in (int, float) or not math.isfinite(position) or not 0 <= position <= 86400
                or event not in {"playing", "progress", "pause", "buffering", "seek", "ended"}
                or not isinstance(data.get("playback_id"), str)):
            raise PlayerError(400, "invalid_event", "Некорректное событие плеера.")
        fingerprint = hashlib.sha256(json.dumps({"event": event, "position": position}, sort_keys=True).encode()).hexdigest()
        now = self.clock()
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT p.* FROM player_playbacks p JOIN player_active a ON a.playback_id=p.id "
                             "WHERE p.id=? AND p.user_id=? AND a.user_id=?", (data["playback_id"], user_id, user_id)).fetchone()
            if row is None:
                raise PlayerError(409, "inactive_playback", "Воспроизведение продолжено в другом окне. Нажмите Play здесь.")
            previous = db.execute("SELECT fingerprint,response FROM player_events WHERE playback_id=? AND seq=?", (row["id"], seq)).fetchone()
            if previous:
                if previous["fingerprint"] != fingerprint:
                    raise PlayerError(409, "sequence_conflict", "Номер события уже использован.")
                return json.loads(previous["response"])
            if seq != row["seq"] + 1:
                raise PlayerError(409, "out_of_order", "События воспроизведения пришли не по порядку.")
            if row["duration"] is not None:
                position = min(position, row["duration"])
            elapsed, advance = now - row["last_at"], position - row["position"]
            credit = 0.0
            if event == "progress" and row["playing"] and 0 <= elapsed <= 20 and 0 < advance <= elapsed * 1.5 + 0.5:
                credit = min(advance, elapsed)
            playing = event == "playing" or (event == "progress" and bool(row["playing"]) and 0 <= advance <= elapsed * 1.5 + 0.5)
            total = row["total"] + credit
            db.execute("UPDATE player_playbacks SET position=?,last_at=?,playing=?,seq=?,total=? WHERE id=?", (
                position, now, int(playing), seq, total, row["id"],
            ))
            if credit:
                cursor = now - credit
                while cursor < now:
                    day = datetime.fromtimestamp(cursor, timezone.utc).date()
                    boundary = datetime.combine(day + timedelta(days=1), datetime.min.time(), timezone.utc).timestamp()
                    stop = min(now, boundary)
                    db.execute("INSERT INTO player_daily VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,track_id,artist,title,day) "
                               "DO UPDATE SET seconds=seconds+excluded.seconds,updated=excluded.updated", (
                                   user_id, row["track_id"], row["artist"], row["title"], day.isoformat(), stop - cursor, now,
                               ))
                    cursor = stop
            response = {"credited_seconds": credit, "total_seconds": total, "active": True, "seq": seq}
            db.execute("INSERT INTO player_events VALUES (?,?,?,?)", (row["id"], seq, fingerprint, json.dumps(response)))
            db.execute("DELETE FROM player_events WHERE playback_id=? AND seq<?", (row["id"], seq - 127))
        return response

    def stats(self, user_id: int, period: str):
        if period not in {"7d", "30d", "all"}:
            raise PlayerError(400, "invalid_period", "Выберите 7 дней, 30 дней или всё время.")
        start = "0000-01-01" if period == "all" else (
            datetime.fromtimestamp(self.clock(), timezone.utc).date() - timedelta(days=int(period[:-1]) - 1)
        ).isoformat()
        with closing(self.connect()) as db:
            rows = db.execute("SELECT * FROM player_daily WHERE user_id=? AND day>=? ORDER BY updated", (user_id, start)).fetchall()
        tracks, artists = {}, {}
        for row in rows:
            track = tracks.setdefault(row["track_id"], {"id": row["track_id"], "seconds": 0})
            track.update(title=row["title"], artist=row["artist"])
            track["seconds"] += row["seconds"]
            artists[row["artist"]] = artists.get(row["artist"], 0) + row["seconds"]
        return {"period": period, "timezone": "UTC", "total_seconds": sum(artists.values()),
                "tracks": sorted(tracks.values(), key=lambda item: item["seconds"], reverse=True),
                "artists": [{"artist": name, "seconds": seconds} for name, seconds in sorted(artists.items(), key=lambda item: item[1], reverse=True)]}
