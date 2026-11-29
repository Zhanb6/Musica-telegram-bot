"""Bounded recognition of explicitly uploaded audio through Shazam's service."""
from __future__ import annotations

import asyncio
import io
import tempfile
import wave
from urllib.parse import urlsplit

MAX_AUDIO_BYTES = 5 * 1024 * 1024
MAX_AUDIO_SECONDS = 15


class RecognitionError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def _format(data: bytes) -> str:
    # Explicit demuxers prevent uploaded playlists from loading local/remote URLs.
    if data[:4] == b'RIFF' and data[8:12] == b'WAVE':
        return 'wav'
    if data[:4] == b'OggS':
        return 'ogg'
    if data[:4] == b'\x1aE\xdf\xa3':
        return 'matroska'
    if data[4:8] == b'ftyp':
        return 'mov'
    if data[:3] == b'ID3' or (len(data) >= 2 and data[0] == 255 and data[1] & 224 == 224):
        return 'mp3'
    raise RecognitionError('invalid_audio', 'Выберите аудио: MP3, WAV, OGG, WebM или M4A.')


async def _decode(data: bytes) -> bytes:
    fmt = _format(data)
    with tempfile.TemporaryDirectory(prefix='musica-recognize-') as directory:
        from pathlib import Path
        source = Path(directory) / 'recording'
        source.write_bytes(data)
        try:
            process = await asyncio.create_subprocess_exec(
                'ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                '-f', fmt, '-i', str(source), '-map', '0:a:0', '-vn',
                '-t', '16', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1',
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            raise RecognitionError('unavailable', 'Распознавание временно недоступно.', 503) from None
        try:
            pcm, _ = await asyncio.wait_for(process.communicate(), 12)
        except BaseException:
            if process.returncode is None:
                process.kill()
            await process.wait()
            raise
    duration = len(pcm) / 32000
    if process.returncode or duration < 2:
        raise RecognitionError('invalid_audio', 'Не удалось прочитать запись. Запишите хотя бы 2 секунды музыки.')
    if duration > MAX_AUDIO_SECONDS + 0.1:
        raise RecognitionError('audio_too_long', 'Нужна короткая запись — не больше 15 секунд.')
    output = io.BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(pcm)
    return output.getvalue()


async def _shazam(data: bytes):
    from aiohttp_retry import ExponentialRetry
    from shazamio import Shazam
    from shazamio.client import HTTPClient
    from shazamio.exceptions import RateLimited
    client = HTTPClient(ExponentialRetry(attempts=1))
    try:
        # Opt-in skew filtering rejects many confidently wrong matches.
        return await Shazam(http_client=client).recognize(data, max_skew=1e-3)
    except RateLimited:
        raise RecognitionError('rate_limited', 'Сервис просит подождать. Попробуйте чуть позже.', 429) from None
    finally:
        await client.close()


def _result(answer) -> dict:
    if hasattr(answer, 'model_dump'):
        answer = answer.model_dump()
    if not isinstance(answer, dict):
        raise ValueError('Invalid provider response')
    track = answer.get('track')
    if not track:
        return {'matched': False}
    if hasattr(track, 'model_dump'):
        track = track.model_dump()
    if not isinstance(track, dict):
        raise ValueError('Invalid provider track')
    title = track.get('title')
    artist = track.get('subtitle') or track.get('artist')
    if not isinstance(title, str) or not isinstance(artist, str) or not title.strip() or not artist.strip():
        raise ValueError('Incomplete provider track')
    title, artist = title.strip()[:300], artist.strip()[:300]
    result = {'matched': True, 'title': title, 'artist': artist, 'query': f'{title[:90]} {artist[:59]}'}
    url = track.get('url')
    if isinstance(url, str):
        parsed = urlsplit(url)
        if parsed.scheme == 'https' and parsed.hostname in {'shazam.com', 'www.shazam.com'} and not parsed.username and not parsed.password and parsed.netloc in {'shazam.com', 'www.shazam.com', 'shazam.com:443', 'www.shazam.com:443'}:
            result['external_url'] = url
    return result


class RecognitionService:
    def __init__(self, *, provider=None):
        self._provider = provider or _shazam
        self._busy = False

    async def recognize(self, data: bytes, mime_type: str = '', filename: str = '') -> dict:
        if not isinstance(data, bytes) or not data:
            raise RecognitionError('invalid_audio', 'Добавьте короткую запись музыки.')
        if len(data) > MAX_AUDIO_BYTES:
            raise RecognitionError('audio_too_large', 'Запись должна быть меньше 5 МБ.', 413)
        if self._busy:
            raise RecognitionError('busy', 'Распознавание занято. Попробуйте через несколько секунд.', 429)
        self._busy = True
        try:
            audio = await _decode(data)
            return _result(await asyncio.wait_for(self._provider(audio), 30))
        except RecognitionError:
            raise
        except TimeoutError:
            raise RecognitionError('timeout', 'Распознавание заняло слишком много времени. Повторите попытку.', 504) from None
        except Exception as error:
            # Provider errors can contain URLs, headers and recording details.
            status = getattr(error, 'status', None)
            if status == 429 or getattr(error, 'status_code', None) == 429:
                raise RecognitionError('rate_limited', 'Сервис просит подождать. Попробуйте чуть позже.', 429) from None
            raise RecognitionError('unavailable', 'Не удалось связаться с сервисом. Повторите попытку.', 503) from None
        finally:
            self._busy = False

    async def close(self):
        """Provider connections are scoped to each recognition request."""
