"""Bounded private-library search and imports; downloads run in child processes."""

import asyncio
import fcntl
import json
import logging
import os
import secrets
import signal
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import aiohttp
import bot
from telegram import Bot
from telegram.error import BadRequest

from .media import MAX_MEDIA_BYTES
from .music_search import merge, search_songs
from .store import PlayerError, Store


MAX_DURATION = 1200
MAX_USER_JOBS = 20
EXTRACT_LOCK = Path(tempfile.gettempdir()) / "musica-extract.lock"
LOG = logging.getLogger(__name__)


class UnsupportedTrack(ValueError):
    pass


def normalized_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise PlayerError(400, "invalid_url", "Вставьте ссылку на одну песню YouTube.")
    url = bot.normalize_youtube_url(value.strip())
    if not url:
        raise PlayerError(400, "invalid_url", "Поддерживается ссылка на одну песню YouTube.")
    return url


def video_id(url):
    return parse_qs(urlsplit(url).query)["v"][0]


class MissingTopic(Exception):
    def __init__(self, thread):
        super().__init__("Telegram topic was deleted")
        self.thread = thread


class ProcessProvider:
    def __init__(self):
        self.search_pool = ThreadPoolExecutor(2, thread_name_prefix="search")
        self.standby, self.expiry, self.running = None, None, 0

    @staticmethod
    async def _spawn(mode):
        return await asyncio.create_subprocess_exec(
            sys.executable, "-m", "player.catalog", "worker", mode,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
        )

    @staticmethod
    async def _kill(process):
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        await process.wait()

    def warm(self):
        """Start one worker early: its imports take seconds. It waits for a payload on stdin."""
        if self.running >= 2:
            return
        if self.expiry:
            self.expiry.cancel()
        self.expiry = asyncio.get_running_loop().call_later(180, lambda: asyncio.ensure_future(self.close()))
        if self.standby is None:
            self.standby = asyncio.ensure_future(self._spawn("download"))

    def _take_standby(self):
        standby, self.standby = self.standby, None
        if self.expiry:
            self.expiry.cancel()
            self.expiry = None
        return standby

    async def close(self):
        standby = self._take_standby()
        if standby:
            try:
                process = await standby
            except OSError:
                return
            await self._kill(process)

    async def _run(self, mode, payload, timeout):
        self.running += 1
        try:
            return await self._communicate(mode, payload, timeout)
        finally:
            self.running -= 1

    async def _communicate(self, mode, payload, timeout):
        process = None
        if mode == "download" and self.standby:
            try:
                process = await self._take_standby()
            except OSError:
                pass
        if process is None or process.returncode is not None:
            process = await self._spawn(mode)
        try:
            output, _ = await asyncio.wait_for(process.communicate(json.dumps(payload).encode()), timeout)
        except BaseException:
            await self._kill(process)
            raise
        if process.returncode or len(output) > 1_000_000:
            raise PlayerError(502, "catalog_unavailable", "Не удалось получить музыку. Попробуйте позже.")
        try:
            result = json.loads(output)
        except (ValueError, UnicodeError):
            raise PlayerError(502, "catalog_unavailable", "Источник музыки пока недоступен.") from None
        if isinstance(result, dict) and result.get("error"):
            if result["error"] == "unsupported":
                raise PlayerError(422, "unsupported_track", "Выберите обычную песню длительностью до 20 минут и размером до 20 МБ.")
            raise PlayerError(502, "catalog_unavailable", "Источник музыки пока недоступен. Попробуйте позже.")
        return result

    async def search(self, query):
        # A child process would spend seconds importing yt-dlp before every search.
        self.warm()
        songs, videos = await asyncio.gather(self._songs(query), self._videos(query), return_exceptions=True)
        if isinstance(songs, BaseException) and isinstance(videos, BaseException):
            raise PlayerError(502, "search_unavailable", "Не удалось выполнить поиск. Попробуйте позже.")
        for name, result in (("Song", songs), ("Video", videos)):
            if isinstance(result, BaseException):
                LOG.warning("%s search failed: %s", name, type(result).__name__)
        return merge(query, [] if isinstance(songs, BaseException) else songs,
                     [] if isinstance(videos, BaseException) else videos, MAX_DURATION)

    async def _songs(self, query):
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as session:
            return await search_songs(session, query)

    async def _videos(self, query):
        work = asyncio.get_running_loop().run_in_executor(self.search_pool, bot.search_youtube, query)
        return [{"url": url, "title": label, "artist": "", "key": key, "duration_seconds": duration}
                for url, label, key, duration in await asyncio.wait_for(work, 12)]

    async def download(self, url, directory, fast=False):
        result = await self._run("download", {"url": url, "directory": str(directory), "fast": fast}, 180)
        return (directory / result["file"], result.get("artist"), result["title"],
                directory / result["cover"] if result.get("cover") else None)


class TelegramUploader:
    def __init__(self, token, db_path):
        self.token, self.db_path = token, db_path

    async def upload(self, user_id, url, path, artist, title, cover):
        try:
            return await self._upload(user_id, path, artist, title, cover)
        except MissingTopic as exc:
            bot.forget_topic(user_id, exc.thread, self.db_path)
            return await self._upload(user_id, path, artist, title, cover)

    async def _upload(self, user_id, path, artist, title, cover):
        async with Bot(self.token) as client:
            thread = None
            me = await client.get_me()
            if getattr(me, "has_topics_enabled", False):
                group = bot.assigned_artist(user_id, artist or "Без исполнителя", title, db_path=self.db_path)
                count = bot.artist_track_count(user_id, group, db_path=self.db_path)
                context = SimpleNamespace(bot=client, application=SimpleNamespace(bot_data={}))
                thread = await bot.artist_topic(
                    context, user_id, group if count + 1 >= bot.ARTIST_TOPIC_THRESHOLD else None,
                    misc=count + 1 < bot.ARTIST_TOPIC_THRESHOLD, db_path=self.db_path,
                )
            target = {"message_thread_id": thread} if thread is not None else {}
            target["duration"] = bot.audio_duration(path)
            try:
                with path.open("rb") as audio:
                    if cover:
                        with cover.open("rb") as thumbnail:
                            sent = await client.send_audio(
                                chat_id=user_id, audio=audio, performer=artist, title=title,
                                filename=bot.display_filename(artist, title, path.suffix[1:]), thumbnail=thumbnail,
                                read_timeout=60, write_timeout=90, **target,
                            )
                    else:
                        sent = await client.send_audio(
                            chat_id=user_id, audio=audio, performer=artist, title=title,
                            filename=bot.display_filename(artist, title, path.suffix[1:]), read_timeout=60, write_timeout=90, **target,
                        )
            except BadRequest as exc:
                if thread is None or not bot.missing_topic(exc):
                    raise
                raise MissingTopic(thread) from exc
        if not sent.audio or not sent.audio.file_id:
            raise PlayerError(502, "upload_failed", "Telegram не подтвердил сохранение песни.")
        return {"audio_file_id": sent.audio.file_id, "message_id": sent.message_id, "message_thread_id": thread}

    async def after_record(self, user_id, artist, title, thread):
        if thread is None:
            return
        # Promote the same five-song artist grouping used by ordinary bot downloads.
        group = bot.assigned_artist(user_id, artist or "Без исполнителя", title, db_path=self.db_path)
        if bot.artist_track_count(user_id, group, db_path=self.db_path) != bot.ARTIST_TOPIC_THRESHOLD:
            return
        with closing(bot.history_connection(self.db_path)) as db:
            row = db.execute("SELECT message_thread_id FROM artist_topics WHERE chat_id=? AND artist_key='__misc__'", (user_id,)).fetchone()
        if row and row[0] != thread:
            async with Bot(self.token) as client:
                context = SimpleNamespace(bot=client, application=SimpleNamespace(bot_data={}))
                await bot.move_recent_misc_tracks(context, user_id, group, row[0], thread, db_path=self.db_path)


class CatalogService:
    def __init__(self, db_path, token, *, store=None, provider=None, uploader=None,
                 max_jobs=64, clock=time.time, download_timeout=185, upload_timeout=120):
        self.db_path, self.store = Path(db_path), store or Store(db_path)
        self.provider = provider or ProcessProvider()
        self.uploader = uploader or TelegramUploader(token, self.db_path)
        self.max_jobs, self.clock = max_jobs, clock
        self.download_timeout, self.upload_timeout = download_timeout, upload_timeout
        self.jobs, self.active, self.searches = {}, {}, set()
        self.lock, self.slot, self.closed = asyncio.Lock(), asyncio.Semaphore(2), False

    def _prune(self):
        now = self.clock()
        for identity, job in list(self.jobs.items()):
            if job["status"] in {"done", "error"} and now - job["updated"] > 3600:
                del self.jobs[identity]
        while len(self.jobs) >= self.max_jobs:
            terminal = next((key for key, job in self.jobs.items() if job["status"] in {"done", "error"}), None)
            if terminal is None:
                break
            del self.jobs[terminal]

    @staticmethod
    def _snapshot(job):
        return {key: (dict(value) if isinstance(value, dict) else value) for key, value in job.items()
                if key in {"id", "status", "stage", "message", "track_id", "error"}}

    def _owned(self, user_id):
        owned = {}
        for track in self.store.tracks(user_id):
            owned.setdefault(bot.song_key(track["performer"], track["title"]), track["id"])
            owned[track["id"]] = track["id"]
        owned.pop("", None)
        return owned

    def _existing(self, user_id, identity, key=""):
        with closing(self.store.connect()) as db:
            rows = db.execute("SELECT video_id,song_key,artist,title FROM sent_tracks WHERE chat_id=? AND audio_file_id IS NOT NULL AND audio_file_id!=''", (user_id,)).fetchall()
        for row in rows:
            if row[0] == identity or key and key in {row[1], bot.song_key(row[2], row[3]) if row[2] and row[3] else ""}:
                return row[0]
        return None

    async def search(self, user_id, query):
        if not isinstance(query, str) or not 2 <= len(query.strip()) <= 150:
            raise PlayerError(400, "invalid_query", "Напишите от 2 до 150 символов для поиска.")
        task = asyncio.current_task()
        if self.closed or len(self.searches) >= 2 or any(owner == user_id for _, owner in self.searches):
            raise PlayerError(429, "search_busy", "Поиск уже идёт. Подождите немного.")
        self.searches.add((task, user_id))
        try:
            entries = await asyncio.wait_for(self.provider.search(query.strip()), 40)
            owned = await asyncio.to_thread(self._owned, user_id)
            results, seen = [], set()
            for entry in entries[:10]:
                url = normalized_url(entry["url"])
                identity = video_id(url)
                key = entry.get("key") or bot.song_key(entry.get("artist"), str(entry.get("title") or ""))
                saved = owned.get(identity) or owned.get(key)
                if saved:  # The same song may be saved from another video.
                    identity, url = saved, f"https://www.youtube.com/watch?v={saved}"
                if identity in seen:
                    continue
                seen.add(identity)
                results.append({"id": identity, "url": url, "title": str(entry.get("title") or identity)[:500],
                                "artist": str(entry.get("artist") or "")[:256],
                                "duration_seconds": entry.get("duration_seconds"), "in_library": bool(saved)})
            return results
        except asyncio.CancelledError:
            raise
        except PlayerError:
            raise
        except Exception:
            raise PlayerError(502, "search_unavailable", "Не удалось выполнить поиск. Попробуйте позже.") from None
        finally:
            self.searches.discard((task, user_id))

    async def add(self, user_id, url, *, fast=False):
        url = normalized_url(url)
        identity = video_id(url)
        async with self.lock:
            if self.closed:
                raise PlayerError(503, "catalog_closed", "Сервис обновляется. Попробуйте позже.")
            active = self.active.setdefault(user_id, {})
            if url in active:
                return self._snapshot(self.jobs[active[url]])
            if len(active) >= MAX_USER_JOBS:
                raise PlayerError(429, "import_queue_full", f"В очереди уже {MAX_USER_JOBS} песен. Дождитесь, пока часть скачается.")
            self._prune()
            if len(self.jobs) >= self.max_jobs:
                raise PlayerError(429, "import_busy", "Очередь загрузки заполнена. Попробуйте позже.")
            existing = await asyncio.to_thread(self._existing, user_id, identity)
            job = {"id": secrets.token_hex(16), "user_id": user_id, "url": url, "fast": fast,
                   "status": "done" if existing else "queued", "message": "Уже в библиотеке" if existing else "В очереди на добавление",
                   "updated": self.clock()}
            if existing:
                job["track_id"] = existing
            self.jobs[job["id"]] = job
            if not existing:
                active[url] = job["id"]
                job["task"] = asyncio.create_task(self._work(job))
            return self._snapshot(job)

    async def status(self, user_id, job_id):
        job = self.jobs.get(job_id)
        if job is None or job["user_id"] != user_id:
            raise PlayerError(404, "job_not_found", "Эта загрузка не найдена. Добавьте песню снова.")
        return self._snapshot(job)

    async def _work(self, job):
        user_id, url = job["user_id"], job["url"]
        try:
            async with self.slot:
                job.update(status="running", stage="downloading", message="Скачиваем песню…")
                with tempfile.TemporaryDirectory(prefix="telega-player-import-") as temporary:
                    directory = Path(temporary)
                    path, artist, title, cover = await asyncio.wait_for(self.provider.download(url, directory, fast=job["fast"]), self.download_timeout)
                    path = Path(path).resolve()
                    if not path.is_relative_to(directory.resolve()) or not path.is_file() or not 0 < path.stat().st_size <= MAX_MEDIA_BYTES:
                        raise PlayerError(422, "unsupported_track", "Плеер поддерживает MP3 размером до 20 МБ.")
                    if cover:
                        cover = Path(cover).resolve()
                        if not cover.is_relative_to(directory.resolve()) or not cover.is_file():
                            cover = None
                    title, artist = str(title)[:500], str(artist)[:256] if artist else None
                    async with bot.delivery_guard(user_id, db_path=self.db_path):
                        existing = await asyncio.to_thread(self._existing, user_id, video_id(url), bot.song_key(artist, title))
                        if existing:
                            job.update(status="done", message="Эта песня уже в библиотеке", track_id=existing)
                            return
                        job.update(stage="uploading", message="Сохраняем в вашу библиотеку…")
                        result = await asyncio.wait_for(self.uploader.upload(user_id, url, path, artist, title, cover), self.upload_timeout)
                        if not isinstance(result.get("audio_file_id"), str) or not result["audio_file_id"]:
                            raise PlayerError(502, "upload_failed", "Telegram не подтвердил сохранение песни.")
                        await asyncio.to_thread(bot.record_sent_track, user_id, url, artist, title, self.db_path,
                                                file_id=result["audio_file_id"], message_id=result.get("message_id"),
                                                message_thread_id=result.get("message_thread_id"))
                        after_record = getattr(self.uploader, "after_record", None)
                        if after_record:
                            try:
                                await asyncio.wait_for(after_record(user_id, artist, title, result.get("message_thread_id")), 30)
                            except (Exception, asyncio.CancelledError):
                                # Audio is already saved. Topic promotion is retried by normal bot operations.
                                pass
                        job.update(status="done", message="Песня добавлена — можно слушать", track_id=video_id(url))
        except asyncio.CancelledError:
            if job["status"] != "done":
                job.update(status="error", message="Добавление прервано обновлением. Попробуйте снова.",
                           error={"code": "import_interrupted", "message": "Добавление прервано. Попробуйте снова."})
            raise
        except Exception as exc:
            message = exc.message if isinstance(exc, PlayerError) else "Не удалось добавить песню. Попробуйте снова позже."
            code = exc.code if isinstance(exc, PlayerError) else "import_failed"
            job.update(status="error", message=message, error={"code": code, "message": message})
        finally:
            job["updated"] = self.clock()
            active = self.active.get(user_id, {})
            if active.get(url) == job["id"]:
                del active[url]

    async def close(self):
        self.closed = True
        tasks = {job["task"] for job in self.jobs.values() if "task" in job and not job["task"].done()}
        tasks.update(task for task, _ in self.searches if task is not asyncio.current_task())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        close_provider = getattr(self.provider, "close", None)
        if close_provider:
            await close_provider()


def worker(mode, payload):
    if mode != "download":
        raise ValueError("Unsupported operation")
    url = normalized_url(payload["url"])
    directory = Path(payload["directory"])

    def check(preview):
        duration = preview.get("duration")
        if (preview.get("is_live") or preview.get("live_status") in {"is_live", "is_upcoming"}
                or not isinstance(duration, (float, int)) or not 0 < duration <= MAX_DURATION):
            raise UnsupportedTrack("Unsupported duration")
        fcntl.flock(lock, fcntl.LOCK_UN)

    # Extraction runs deno, about 300 MB: two at once do not fit in the container's memory.
    with EXTRACT_LOCK.open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path, artist, title, cover = bot.download_media(
            url, "mp3", directory, "fast" if payload.get("fast") else "128", check)
    if path.stat().st_size > MAX_MEDIA_BYTES:
        raise UnsupportedTrack("Unsupported size")
    return {"file": path.name, "artist": artist, "title": title, "cover": cover.name if cover else None}


if __name__ == "__main__":
    try:
        value = worker(sys.argv[2], json.loads(sys.stdin.buffer.read(8192)))
    except UnsupportedTrack:
        value = {"error": "unsupported"}
    except Exception:
        value = {"error": "unavailable"}
    print(json.dumps(value, ensure_ascii=False))
