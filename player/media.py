"""Server-side Bot API downloads. File IDs and token-bearing URLs never reach clients."""

import asyncio
import hashlib
import os
import re
import secrets
from pathlib import Path
from contextlib import asynccontextmanager
from weakref import WeakValueDictionary

import aiohttp
from mutagen import File as AudioFile, MutagenError

from .store import PlayerError


MAX_MEDIA_BYTES = 20_000_000


class TelegramMedia:
    def __init__(self, token: str, session: aiohttp.ClientSession):
        self.token, self.session = token, session

    async def download(self, file_id: str, target: Path):
        try:
            async with self.session.post(
                f"https://api.telegram.org/bot{self.token}/getFile", json={"file_id": file_id}, allow_redirects=False,
            ) as response:
                result = await response.json()
            if not result.get("ok"):
                if "too big" in str(result.get("description", "")).lower():
                    raise PlayerError(422, "unsupported_media", "Telegram не позволяет плееру получить MP3 больше 20 МБ.")
                raise PlayerError(502, "media_unavailable", "Telegram пока не отдал файл. Попробуйте позже.")
            info = result["result"]
            if info.get("file_size", 0) > MAX_MEDIA_BYTES:
                raise PlayerError(422, "unsupported_media", "Этот MP3 больше 20 МБ и недоступен плееру через Telegram Bot API.")
            path = info.get("file_path", "")
            if not re.fullmatch(r"[A-Za-z0-9_./-]+", path) or ".." in path.split("/") or path.startswith("/"):
                raise PlayerError(502, "media_unavailable", "Telegram вернул некорректный путь файла.")
            async with self.session.get(
                f"https://api.telegram.org/file/bot{self.token}/{path}", allow_redirects=False,
            ) as response:
                if response.status != 200:
                    raise PlayerError(502, "media_unavailable", "Не удалось получить MP3 из Telegram.")
                if response.content_length and response.content_length > MAX_MEDIA_BYTES:
                    raise PlayerError(422, "unsupported_media", "Этот MP3 больше доступного лимита 20 МБ.")
                size = 0
                with target.open("wb") as output:
                    async for chunk in response.content.iter_chunked(65536):
                        size += len(chunk)
                        if size > MAX_MEDIA_BYTES:
                            raise PlayerError(422, "unsupported_media", "Этот MP3 больше доступного лимита 20 МБ.")
                        output.write(chunk)
            if not size:
                raise PlayerError(502, "media_unavailable", "Telegram вернул пустой файл.")
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, KeyError):
            raise PlayerError(502, "media_unavailable", "Не удалось получить файл из Telegram. Попробуйте позже.") from None


class MediaCache:
    def __init__(self, directory: Path, downloader, max_bytes: int = 256_000_000):
        if max_bytes < MAX_MEDIA_BYTES:
            raise ValueError("Cache must fit at least one 20 MB MP3")
        self.directory, self.downloader, self.max_bytes = directory, downloader, max_bytes
        directory.mkdir(parents=True, exist_ok=True)
        self.downloads = asyncio.Semaphore(3)
        self.file_locks = WeakValueDictionary()
        self.unsupported = set()
        self.pinned = {}
        for partial in directory.glob("*.part"):
            if re.fullmatch(r"[a-f0-9]{32}\.part", partial.name):
                partial.unlink(missing_ok=True)

    def path(self, file_id: str):
        return self.directory / (hashlib.sha256(file_id.encode()).hexdigest() + ".mp3")

    def duration(self, file_id: str):
        path = self.path(file_id)
        if path.is_file():
            try:
                audio = AudioFile(path)
                return float(audio.info.length) if audio else None
            except (MutagenError, OSError, ValueError):
                pass
        return None

    def cached(self, file_id: str):
        target = self.path(file_id)
        if target.is_file() and 0 < target.stat().st_size <= MAX_MEDIA_BYTES:
            os.utime(target, None)
            return target
        return None

    async def get(self, file_id: str):
        if target := self.cached(file_id):
            return target
        # Concurrent requests for one song share its download; other songs do not wait for it.
        lock = self.file_locks.get(file_id)
        if lock is None:
            lock = self.file_locks[file_id] = asyncio.Lock()
        async with lock, self.downloads:
            if file_id in self.unsupported:
                raise PlayerError(422, "unsupported_media", "Этот MP3 больше доступного лимита Telegram в 20 МБ.")
            if target := self.cached(file_id):
                return target
            target = self.path(file_id)
            temporary = self.directory / (secrets.token_hex(16) + ".part")
            try:
                await self.downloader.download(file_id, temporary)
                size = temporary.stat().st_size
                if not 0 < size <= MAX_MEDIA_BYTES:
                    raise PlayerError(422, "unsupported_media", "Этот MP3 не помещается в лимит Telegram в 20 МБ.")
                # No await from here to replace(): eviction cannot interleave with another task.
                files = sorted(self.directory.glob("*.mp3"), key=lambda file: file.stat().st_mtime)
                total = sum(file.stat().st_size for file in files)
                for file in files:
                    if total + size <= self.max_bytes:
                        break
                    if self.pinned.get(file):
                        continue
                    total -= file.stat().st_size
                    file.unlink()
                if total + size > self.max_bytes:
                    raise PlayerError(503, "cache_busy", "Плеер занят передачей других песен. Попробуйте ещё раз.")
                temporary.chmod(0o600)
                temporary.replace(target)
            except PlayerError as exc:
                if exc.code == "unsupported_media":
                    self.unsupported.add(file_id)
                raise
            finally:
                temporary.unlink(missing_ok=True)
            return target

    @asynccontextmanager
    async def lease(self, file_id: str):
        while True:
            path = await self.get(file_id)
            if path.is_file():
                self.pinned[path] = self.pinned.get(path, 0) + 1
                break
        try:
            yield path
        finally:
            self.pinned[path] -= 1
            if not self.pinned[path]:
                self.pinned.pop(path)
