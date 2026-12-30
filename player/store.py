"""Additive playback data, independent of download/favorite history."""

import base64
import hashlib
import json
import math
import secrets
import sqlite3
import time
import unicodedata
from contextlib import closing
from datetime import datetime, timedelta, timezone

from bot import history_connection, library_groups, primary_artist, song_key
from player.titles import COMPILATION, clean_tracks, mark_duplicates


SESSION_SECONDS = 12 * 3600
PREFERENCE_LIMIT = 2000  # The same as in static/preferences.mjs.
LYRICS_RETRY_SECONDS = 7 * 86400  # A song without lyrics may get them later.
# Kazakhstan has one fixed offset; listening days follow it.
LOCAL_TZ = timezone(timedelta(hours=5))
FORGOTTEN_DAYS = 30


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
                CREATE TABLE IF NOT EXISTS player_sync_state (
                    user_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL,
                    preferences TEXT NOT NULL, updated REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS player_lyrics (
                    track_id TEXT PRIMARY KEY, lines TEXT NOT NULL,
                    synced INTEGER NOT NULL, updated REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS player_resume (
                    user_id INTEGER PRIMARY KEY, track_id TEXT NOT NULL,
                    position REAL NOT NULL, duration REAL, updated REAL NOT NULL,
                    completed INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS player_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, playback_id TEXT NOT NULL UNIQUE,
                    user_id INTEGER NOT NULL, track_id TEXT NOT NULL,
                    artist TEXT NOT NULL, title TEXT NOT NULL,
                    started REAL NOT NULL, updated REAL NOT NULL,
                    position REAL NOT NULL DEFAULT 0, seconds REAL NOT NULL DEFAULT 0,
                    event TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS player_history_user_started ON player_history(user_id,started,id);
            """)
            # Existing active legacy sessions remain valid; their first new playing
            # event establishes the server-owned sampled-progress budget.
            db.execute("BEGIN IMMEDIATE")
            columns = {row[1] for row in db.execute("PRAGMA table_info(player_playbacks)")}
            for name, definition in (("segment_started", "REAL"), ("segment_credit", "REAL NOT NULL DEFAULT 0"),
                                     ("sampled_seconds", "REAL NOT NULL DEFAULT 0")):
                if name not in columns:
                    db.execute(f"ALTER TABLE player_playbacks ADD COLUMN {name} {definition}")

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
                        json.dumps(user), now + SESSION_SECONDS, digest,
                    ))
                    return existing_token, session["csrf"]
            token, csrf = secrets.token_hex(32), secrets.token_hex(32)
            db.execute("INSERT INTO player_sessions VALUES (?, ?, ?, ?, ?)", (
                hashlib.sha256(token.encode()).hexdigest(), user["id"], json.dumps(user), csrf,
                now + SESSION_SECONDS,
            ))
        return token, csrf

    def session(self, token: str):
        if not isinstance(token, str) or len(token) != 64:
            raise PlayerError(401, "unauthorized", "Откройте плеер через Telegram.")
        now = self.clock()
        with closing(self.connect()) as db, db:
            row = db.execute("SELECT * FROM player_sessions WHERE digest=? AND expires>?", (
                hashlib.sha256(token.encode()).hexdigest(), now,
            )).fetchone()
            if row is None:
                raise PlayerError(401, "unauthorized", "Сессия закончилась. Откройте плеер заново.")
            # Keep an open player signed in: initData itself cannot be reused after an hour.
            renewed = row["expires"] - now < SESSION_SECONDS / 2
            if renewed:
                db.execute("UPDATE player_sessions SET expires=? WHERE digest=?", (now + SESSION_SECONDS, row["digest"]))
        return {**dict(row), "renewed": renewed}

    def tracks(self, user_id: int):
        result = [{"id": track["video_id"], "title": track["title"], "artist": artist,
                   "performer": track["artist"], "audio_file_id": track["audio_file_id"]}
                for artist, tracks in library_groups(user_id, self.path)
                for track in tracks if track["audio_file_id"]]
        performers = {track["id"]: track["performer"] for track in result}
        for track in result:
            track["compilation"] = bool(COMPILATION.search(track["title"]))
        clean_tracks(result)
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
        mark_duplicates(result, performers)
        return result

    def track(self, user_id: int, track_id: str):
        result = next((track for track in self.tracks(user_id) if track["id"] == track_id), None)
        if result is None:
            raise PlayerError(404, "not_found", "Эта песня не найдена в вашей MP3-библиотеке.")
        return result

    def audio_file_id(self, user_id: int, track_id: str) -> str:
        """Streaming asks for the same song many times, so do not build the whole library."""
        with closing(self.connect()) as db:
            row = db.execute("SELECT audio_file_id FROM sent_tracks WHERE chat_id=? AND video_id=?", (user_id, track_id)).fetchone()
        if row is None or not row["audio_file_id"]:
            raise PlayerError(404, "not_found", "Эта песня не найдена в вашей MP3-библиотеке.")
        return row["audio_file_id"]

    def lyrics(self, track_id: str):
        """Lyrics belong to the video, so every owner of the song shares them."""
        with closing(self.connect()) as db:
            row = db.execute("SELECT lines,synced,updated FROM player_lyrics WHERE track_id=?", (track_id,)).fetchone()
        if row is None:
            return None
        lines = json.loads(row["lines"])
        if not lines and self.clock() - row["updated"] > LYRICS_RETRY_SECONDS:
            return None
        return {"lines": lines, "synced": bool(row["synced"])}

    def save_lyrics(self, track_id: str, lines: list, synced: bool):
        with closing(self.connect()) as db, db:
            db.execute("INSERT INTO player_lyrics VALUES (?,?,?,?) ON CONFLICT(track_id) DO UPDATE SET "
                       "lines=excluded.lines,synced=excluded.synced,updated=excluded.updated",
                       (track_id, json.dumps(lines, ensure_ascii=False), int(synced), self.clock()))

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

    def delete_tracks(self, user_id: int, track_ids: list, from_chat: bool = False):
        """Forget songs with their repeated copies. The bot removes the MP3 messages only when asked."""
        if (not isinstance(track_ids, list) or not 0 < len(track_ids) <= 2000
                or any(not isinstance(track, str) for track in track_ids) or not isinstance(from_chat, bool)):
            raise PlayerError(400, "invalid_track", "Выберите песню.")
        tracks = self.tracks(user_id)
        shown = {track["id"]: track.get("duplicate_of") or track["id"] for track in tracks}
        if any(track not in shown for track in track_ids):
            raise PlayerError(404, "not_found", "Эта песня не найдена в вашей MP3-библиотеке.")
        wanted = {shown[track] for track in track_ids}
        ids = {track for track, copy in shown.items() if copy in wanted}
        def identity(row):
            artist, _, title = (row["song_key"] or "").partition("|")
            return song_key(row["artist"] or artist, row["title"] or title) or row["song_key"] or row["video_id"]
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute("SELECT video_id,song_key,artist,title,message_id,video_file_id FROM sent_tracks "
                              "WHERE chat_id=? AND audio_file_id IS NOT NULL", (user_id,)).fetchall()
            # The library shows one copy of a song; the others would come back in its place.
            keys = {identity(row) for row in rows if row["video_id"] in ids}
            rows = [row for row in rows if identity(row) in keys]
            messages = 0
            for row in rows:
                db.execute("UPDATE favorite_copies SET pending_delete=1,desired_favorite=0 WHERE chat_id=? AND source_message_id=?",
                           (user_id, row["message_id"]))
                if row["video_file_id"]:
                    db.execute("UPDATE sent_tracks SET audio_file_id=NULL,favorite=0 WHERE chat_id=? AND video_id=?", (user_id, row["video_id"]))
                else:
                    db.execute("DELETE FROM sent_tracks WHERE chat_id=? AND video_id=?", (user_id, row["video_id"]))
                    if from_chat and row["message_id"] and not db.execute(
                            "SELECT 1 FROM sent_tracks WHERE chat_id=? AND message_id=?", (user_id, row["message_id"])).fetchone():
                        messages += db.execute("INSERT OR IGNORE INTO song_message_deletions(chat_id,message_id) VALUES(?,?)",
                                               (user_id, row["message_id"])).rowcount
                db.execute("DELETE FROM player_hidden_tracks WHERE user_id=? AND track_id=?", (user_id, row["video_id"]))
                db.execute("DELETE FROM player_resume WHERE user_id=? AND track_id=?", (user_id, row["video_id"]))
                db.execute("DELETE FROM player_playlist_items WHERE track_id=? AND playlist_id IN "
                           "(SELECT id FROM player_playlists WHERE user_id=?)", (row["video_id"], user_id))
        return {"deleted": [row["video_id"] for row in rows], "chat_messages": messages}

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
        name = self.playlist_name(data["name"]) if "name" in data else None
        tracks = data.get("track_ids", [])
        if (not isinstance(tracks, list) or len(tracks) > 500 or any(not isinstance(track, str) for track in tracks)
                or len(set(tracks)) != len(tracks)):
            raise PlayerError(400, "invalid_playlist", "В плейлисте должно быть до 500 разных песен.")
        # Saved entries may have left the library; they must not block other edits.
        library_ids = {track["id"] for track in self.tracks(user_id)} | set(owned["track_ids"]) if tracks else set()
        if any(track not in library_ids for track in tracks):
            raise PlayerError(404, "not_found", "Одна из песен не найдена в вашей MP3-библиотеке.")
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT name FROM player_playlists WHERE id=? AND user_id=?", (playlist_id, user_id)).fetchone()
            if row is None:
                raise PlayerError(404, "not_found", "Плейлист не найден.")
            # Write only what was sent: the other half may have changed meanwhile.
            name = row["name"] if name is None else name
            db.execute("UPDATE player_playlists SET name=?,updated=? WHERE id=? AND user_id=?", (name, self.clock(), playlist_id, user_id))
            if "track_ids" in data:
                db.execute("DELETE FROM player_playlist_items WHERE playlist_id=?", (playlist_id,))
                db.executemany("INSERT INTO player_playlist_items VALUES (?,?,?)", ((playlist_id, track, index) for index, track in enumerate(tracks)))
            else:
                tracks = [item[0] for item in db.execute(
                    "SELECT track_id FROM player_playlist_items WHERE playlist_id=? ORDER BY position", (playlist_id,))]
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
            db.execute("UPDATE player_history SET event='stopped',updated=? WHERE user_id=? AND event IN ('playing','progress')",
                       (self.clock(), user_id))
            db.execute("DELETE FROM player_events WHERE playback_id IN (SELECT id FROM player_playbacks WHERE user_id=?)", (user_id,))
            db.execute("DELETE FROM player_playbacks WHERE user_id=?", (user_id,))
            db.execute("INSERT INTO player_playbacks (id,user_id,track_id,artist,title,duration,last_at) VALUES (?,?,?,?,?,?,?)", (
                playback_id, user_id, track["id"], track["artist"], track["title"], duration, self.clock(),
            ))
            db.execute("INSERT INTO player_active VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET playback_id=excluded.playback_id", (
                user_id, playback_id,
            ))
        return {"playback_id": playback_id, "seq": 0, "sampled_progress": True, "progress_interval_seconds": 30}

    def event(self, user_id: int, data: dict):
        seq, position, event = data.get("seq"), data.get("position"), data.get("event")
        if (type(seq) is not int or not 1 <= seq <= 2**31
                or type(position) not in (int, float) or not math.isfinite(position) or not 0 <= position <= 86400
                or event not in {"playing", "progress", "pause", "buffering", "seek", "ended"}
                or not isinstance(data.get("playback_id"), str)):
            raise PlayerError(400, "invalid_event", "Некорректное событие плеера.")
        sampled = "listened_seconds" in data or "sampled_seconds" in data
        listened, sampled_seconds = data.get("listened_seconds"), data.get("sampled_seconds")
        if sampled and (event != "progress"
                        or type(listened) not in (int, float) or not math.isfinite(listened) or not 0 <= listened <= 60
                        or type(sampled_seconds) not in (int, float) or not math.isfinite(sampled_seconds)
                        or not 0 < sampled_seconds <= 86400):
            raise PlayerError(400, "invalid_event", "Некорректный интервал прослушивания.")
        identity = {"event": event, "position": position}
        if sampled:
            identity.update(listened_seconds=listened, sampled_seconds=sampled_seconds)
        fingerprint = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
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
            reported_position = position
            if row["duration"] is not None:
                position = min(position, row["duration"])
            elapsed, advance = now - row["last_at"], position - row["position"]
            credit = 0.0
            segment_started, segment_credit = row["segment_started"], row["segment_credit"]
            previous_sampled = row["sampled_seconds"]
            credit_end = now
            if sampled:
                sample_span = sampled_seconds - previous_sampled
                # Client samples may arrive together after a retry. Spend a shared
                # server-clock budget, not fresh elapsed time for every packet.
                reported_advance = reported_position - row["position"]
                continuous = (row["playing"] and segment_started is not None and 0 < sample_span <= 60
                              and advance > 0 and 0 < reported_advance <= sample_span * 4 + 0.75
                              and listened <= sample_span + 0.001 and listened <= reported_advance / 0.25 + 0.001)
                if continuous:
                    budget = max(0, now - segment_started - segment_credit)
                    bounded_listened = listened * min(1, advance / reported_advance)
                    credit = min(bounded_listened, budget)
                    credit_end = min(now, segment_started + sampled_seconds)
                playing = bool(continuous)
                previous_sampled = max(previous_sampled, sampled_seconds)
            else:
                if event == "progress" and row["playing"] and 0 <= elapsed <= 20 and 0 < advance <= elapsed * 1.5 + 0.5:
                    credit = min(advance, elapsed)
                playing = event == "playing" or (event == "progress" and bool(row["playing"]) and 0 <= advance <= elapsed * 1.5 + 0.5)
            if event == "playing":
                segment_started, segment_credit, previous_sampled = now, 0, 0
            elif event == "progress":
                segment_credit += credit
            else:
                segment_started, segment_credit, previous_sampled = None, 0, 0
            total = row["total"] + credit
            db.execute("UPDATE player_playbacks SET position=?,last_at=?,playing=?,seq=?,total=?,"
                       "segment_started=?,segment_credit=?,sampled_seconds=? WHERE id=?", (
                position, now, int(playing), seq, total, segment_started, segment_credit, previous_sampled, row["id"],
            ))
            if credit:
                cursor = credit_end - credit
                while cursor < credit_end:
                    day = datetime.fromtimestamp(cursor, LOCAL_TZ).date()
                    boundary = datetime.combine(day + timedelta(days=1), datetime.min.time(), LOCAL_TZ).timestamp()
                    stop = min(credit_end, boundary)
                    db.execute("INSERT INTO player_daily VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,track_id,artist,title,day) "
                               "DO UPDATE SET seconds=seconds+excluded.seconds,updated=excluded.updated", (
                                   user_id, row["track_id"], row["artist"], row["title"], day.isoformat(), stop - cursor, now,
                               ))
                    cursor = stop
            if event == "playing" or credit > 0:
                db.execute("INSERT OR IGNORE INTO player_history(playback_id,user_id,track_id,artist,title,started,updated,position,event) "
                           "VALUES(?,?,?,?,?,?,?,?,?)", (row["id"], user_id, row["track_id"], row["artist"], row["title"], now - credit, now, position, event))
            history = db.execute("SELECT 1 FROM player_history WHERE playback_id=?", (row["id"],)).fetchone()
            if history:
                db.execute("UPDATE player_history SET updated=?,position=?,seconds=seconds+?,event=? WHERE playback_id=?",
                           (now, position, credit, event, row["id"]))
            if history or row["playing"] or event in {"pause", "seek", "ended"}:
                db.execute("INSERT INTO player_resume(user_id,track_id,position,duration,updated,completed) VALUES(?,?,?,?,?,?) "
                           "ON CONFLICT(user_id) DO UPDATE SET track_id=excluded.track_id,position=excluded.position,"
                           "duration=excluded.duration,updated=excluded.updated,completed=excluded.completed",
                           (user_id, row["track_id"], position, row["duration"], now, int(event == "ended")))
            response = {"credited_seconds": credit, "total_seconds": total, "active": True, "seq": seq}
            db.execute("INSERT INTO player_events VALUES (?,?,?,?)", (row["id"], seq, fingerprint, json.dumps(response)))
            db.execute("DELETE FROM player_events WHERE playback_id=? AND seq<?", (row["id"], seq - 127))
        return response

    @staticmethod
    def _timestamp(value):
        try:
            if type(value) not in (int, float) or not math.isfinite(value):
                return None
            return datetime.fromtimestamp(value, timezone.utc).isoformat()
        except (ValueError, OverflowError, OSError):
            return None

    @staticmethod
    def _preferences(value, tracks, *, strict=False):
        defaults = {"queue": [], "context": [], "contextTrack": None, "shuffle": False, "repeat": "off", "sort": "recent"}
        if not isinstance(value, dict):
            if strict:
                raise PlayerError(400, "invalid_preferences", "Передайте настройки плеера.")
            return defaults
        valid = {track["id"] for track in tracks if track.get("supported") is not False}
        if strict:
            if set(value) != set(defaults):
                raise PlayerError(400, "invalid_preferences", "Передайте все настройки плеера без дополнительных полей.")
            for key in ("queue", "context"):
                ids = value[key]
                if not isinstance(ids, list) or len(ids) > PREFERENCE_LIMIT or any(not isinstance(identity, str) or identity not in valid for identity in ids):
                    raise PlayerError(400, "invalid_preferences", "Подборка содержит недоступные песни или слишком много записей.")
            if (len(set(value["context"])) != len(value["context"]) or type(value["shuffle"]) is not bool
                    or value["repeat"] not in ("off", "all", "one") or value["sort"] not in ("recent", "title", "artist")
                    or value["contextTrack"] is not None and (not isinstance(value["contextTrack"], str) or value["contextTrack"] not in value["context"])):
                raise PlayerError(400, "invalid_preferences", "Некорректные настройки плеера.")
        for key in ("queue", "context"):
            ids = value.get(key)
            defaults[key] = [identity for identity in (ids[:PREFERENCE_LIMIT] if isinstance(ids, list) else []) if isinstance(identity, str) and identity in valid]
        defaults["context"] = list(dict.fromkeys(defaults["context"]))
        anchor = value.get("contextTrack")
        defaults["contextTrack"] = anchor if isinstance(anchor, str) and anchor in defaults["context"] else None
        defaults["shuffle"] = value.get("shuffle") is True
        defaults["repeat"] = value.get("repeat") if value.get("repeat") in ("off", "all", "one") else "off"
        defaults["sort"] = value.get("sort") if value.get("sort") in ("recent", "title", "artist") else "recent"
        return defaults

    def player_state(self, user_id: int, tracks=None):
        tracks = self.tracks(user_id) if tracks is None else tracks
        with closing(self.connect()) as db:
            settings = db.execute("SELECT * FROM player_sync_state WHERE user_id=?", (user_id,)).fetchone()
            resume = db.execute("SELECT * FROM player_resume WHERE user_id=?", (user_id,)).fetchone()
        try:
            preferences = json.loads(settings["preferences"]) if settings else None
        except (ValueError, TypeError):
            preferences = None
        result = {"revision": settings["revision"] if settings and type(settings["revision"]) is int and settings["revision"] >= 0 else 0,
                  "preferences": self._preferences(preferences, tracks), "updated_at": self._timestamp(settings["updated"]) if settings else None,
                  "resume": None}
        available = {track["id"] for track in tracks if not track.get("hidden") and track.get("supported") is not False}
        if (resume and resume["track_id"] in available and type(resume["position"]) in (int, float)
                and math.isfinite(resume["position"]) and 0 <= resume["position"] <= 86400):
            duration = resume["duration"]
            duration = duration if type(duration) in (int, float) and math.isfinite(duration) and duration > 0 else None
            result["resume"] = {"track_id": resume["track_id"], "position": min(resume["position"], duration) if duration else resume["position"],
                                "duration": duration, "updated_at": self._timestamp(resume["updated"]), "completed": bool(resume["completed"])}
        return result

    def save_player_state(self, user_id: int, revision, preferences, tracks=None):
        if type(revision) is not int or not 0 <= revision < 2**53:
            raise PlayerError(400, "invalid_revision", "Некорректная версия настроек.")
        tracks = self.tracks(user_id) if tracks is None else tracks
        validated = self._preferences(preferences, tracks, strict=True)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT revision FROM player_sync_state WHERE user_id=?", (user_id,)).fetchone()
            current = previous["revision"] if previous and type(previous["revision"]) is int and previous["revision"] >= 0 else 0
            if current != revision:
                raise PlayerError(409, "state_conflict", "Настройки изменились на другом устройстве. Загрузите актуальную версию.")
            db.execute("INSERT INTO player_sync_state(user_id,revision,preferences,updated) VALUES(?,?,?,?) "
                       "ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,preferences=excluded.preferences,updated=excluded.updated",
                       (user_id, current + 1, json.dumps(validated), self.clock()))
        return self.player_state(user_id, tracks)

    def listening_history(self, user_id: int, *, limit=20, before=None, tracks=None):
        if type(limit) is not int or not 1 <= limit <= 50:
            raise PlayerError(400, "invalid_history", "Размер страницы истории должен быть от 1 до 50.")
        cursor = None
        if before is not None:
            try:
                if not isinstance(before, str) or not 1 <= len(before) <= 160:
                    raise ValueError()
                cursor = json.loads(base64.urlsafe_b64decode(before + "=" * (-len(before) % 4)))
                if (not isinstance(cursor, list) or len(cursor) != 2 or type(cursor[0]) not in (int, float)
                        or not math.isfinite(cursor[0]) or cursor[0] < 0 or type(cursor[1]) is not int or cursor[1] < 1):
                    raise ValueError()
            except (ValueError, TypeError, UnicodeError):
                raise PlayerError(400, "invalid_history", "Некорректная страница истории.") from None
        with closing(self.connect()) as db:
            condition = " AND (started<? OR (started=? AND id<?))" if cursor else ""
            params = (user_id, cursor[0], cursor[0], cursor[1], limit + 1) if cursor else (user_id, limit + 1)
            rows = db.execute("SELECT * FROM player_history WHERE user_id=?" + condition + " ORDER BY started DESC,id DESC LIMIT ?", params).fetchall()
        tracks = self.tracks(user_id) if tracks is None else tracks
        owned = {track["id"]: track for track in tracks}
        items = [{"id": row["playback_id"], "track_id": row["track_id"], "title": row["title"], "artist": row["artist"],
                  "started_at": self._timestamp(row["started"]), "updated_at": self._timestamp(row["updated"]), "position": row["position"],
                  "seconds": row["seconds"], "event": row["event"], "available": row["track_id"] in owned and owned[row["track_id"]].get("supported") is not False,
                  "hidden": bool(owned.get(row["track_id"], {}).get("hidden"))} for row in rows[:limit]]
        last = rows[limit - 1] if len(rows) > limit else None
        next_cursor = base64.urlsafe_b64encode(json.dumps([last["started"], last["id"]]).encode()).decode().rstrip("=") if last else None
        return {"items": items, "next_cursor": next_cursor, "timezone": "UTC"}

    def mix(self, user_id: int, *, seed=None, limit=30, tracks=None, forgotten=False):
        if type(limit) is not int or not 1 <= limit <= 100 or seed is not None and (not isinstance(seed, str) or not 1 <= len(seed) <= 64):
            raise PlayerError(400, "invalid_mix", "Некорректные параметры подборки.")
        seed = seed if seed is not None else datetime.fromtimestamp(self.clock(), timezone.utc).date().isoformat()
        tracks = self.tracks(user_id) if tracks is None else tracks
        shown = {track["id"]: track.get("duplicate_of") or track["id"] for track in tracks}
        tracks = [track for track in tracks if not track.get("hidden") and track.get("supported") is not False
                  and not track.get("compilation") and not track.get("duplicate_of")]
        with closing(self.connect()) as db:
            seconds = dict(db.execute("SELECT track_id,SUM(seconds) FROM player_daily WHERE user_id=? GROUP BY track_id", (user_id,)).fetchall())
            played = {}
            for track_id, day in db.execute("SELECT track_id,MAX(day) FROM player_daily WHERE user_id=? AND seconds>0 GROUP BY track_id", (user_id,)):
                key = shown.get(track_id, track_id)
                played[key] = max(day, played.get(key, day))
        if forgotten:
            # Songs that were never played qualify too.
            since = (datetime.fromtimestamp(self.clock(), LOCAL_TZ).date() - timedelta(days=FORGOTTEN_DAYS)).isoformat()
            tracks = [track for track in tracks if played.get(track["id"], "") < since]
        def priority(track):
            weight = 1 if forgotten else 1 + 3 * bool(track.get("favorite")) + .75 * math.log1p(max(0, seconds.get(track["id"], 0)) / 60)
            try:
                age = max(0, self.clock() - datetime.fromisoformat(track["added_at"]).timestamp()) / 86400
                weight += min(age, 180) / FORGOTTEN_DAYS if forgotten else 1 / (1 + age / 14)
            except (ValueError, TypeError, KeyError):
                pass
            random = (int.from_bytes(hashlib.sha256(f"{user_id}:{seed}:{track['id']}".encode()).digest()[:8], "big") + 1) / (2**64 + 1)
            return (-math.log(random) / weight, track["id"])
        ranked = sorted(tracks, key=priority)
        result = []
        while ranked and len(result) < limit:
            used = set()
            remaining = []
            for track in ranked:
                if track["artist"] not in used and len(result) < limit:
                    result.append(track["id"]); used.add(track["artist"])
                else:
                    remaining.append(track)
            ranked = remaining
        return {"track_ids": result, "seed": seed, "generated_at": self._timestamp(self.clock()), "reason": "forgotten" if forgotten else "favorites/listening/recency"}

    def stats(self, user_id: int, period: str):
        if period not in {"7d", "30d", "all"}:
            raise PlayerError(400, "invalid_period", "Выберите 7 дней, 30 дней или всё время.")
        start = "0000-01-01" if period == "all" else (
            datetime.fromtimestamp(self.clock(), LOCAL_TZ).date() - timedelta(days=int(period[:-1]) - 1)
        ).isoformat()
        with closing(self.connect()) as db:
            rows = db.execute("SELECT * FROM player_daily WHERE user_id=? AND day>=? ORDER BY updated", (user_id, start)).fetchall()
        names = {track["id"]: track for track in self.tracks(user_id)}
        tracks, artists = {}, {}
        for row in rows:
            row = {**dict(row), **{key: names[row["track_id"]][key] for key in ("title", "artist") if row["track_id"] in names}}
            track = tracks.setdefault(row["track_id"], {"id": row["track_id"], "seconds": 0})
            track.update(title=row["title"], artist=row["artist"])
            track["seconds"] += row["seconds"]
            artists[row["artist"]] = artists.get(row["artist"], 0) + row["seconds"]
        return {"period": period, "timezone": "+05:00", "total_seconds": sum(artists.values()),
                "tracks": sorted(tracks.values(), key=lambda item: item["seconds"], reverse=True),
                "artists": [{"artist": name, "seconds": seconds} for name, seconds in sorted(artists.items(), key=lambda item: item[1], reverse=True)]}
