import asyncio
import io
import shutil
import unittest
import wave
from unittest.mock import AsyncMock, patch

from player.recognition import MAX_AUDIO_BYTES, RecognitionError, RecognitionService, _decode, _format, _result


def recording(seconds=3):
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(b'\0\0' * (seconds * 16000))
    return stream.getvalue()


class RecognitionTests(unittest.IsolatedAsyncioTestCase):
    async def test_empty_oversized_and_playlist_never_reach_provider(self):
        provider = AsyncMock()
        service = RecognitionService(provider=provider)
        for data, code in [(b'', 'invalid_audio'), (b'X' * (MAX_AUDIO_BYTES + 1), 'audio_too_large'), (b'#EXTM3U\nhttps://localhost/private', 'invalid_audio')]:
            with self.subTest(code=code), self.assertRaises(RecognitionError) as caught:
                await service.recognize(data)
            self.assertEqual(caught.exception.code, code)
        provider.assert_not_awaited()

    async def test_match_normalized_and_no_extra_provider_data(self):
        provider = AsyncMock(return_value={'track': {'title': ' Song ', 'subtitle': ' Artist ', 'url': 'https://www.shazam.com/track/123/song', 'secret': 'private'}})
        with patch('player.recognition._decode', AsyncMock(return_value=b'wav')):
            result = await RecognitionService(provider=provider).recognize(b'anything', 'audio/webm', 'bad-name')
        self.assertEqual(result, {'matched': True, 'title': 'Song', 'artist': 'Artist', 'query': 'Song Artist', 'external_url': 'https://www.shazam.com/track/123/song'})
        provider.assert_awaited_once_with(b'wav')

    async def test_no_match_and_unsafe_external_urls(self):
        self.assertEqual(_result({}), {'matched': False})
        for url in ['javascript:alert(1)', 'https://evil.test/song', 'https://www.shazam.com@evil.test/', 'https://www.shazam.com:bad/', 'http://www.shazam.com/']:
            self.assertNotIn('external_url', _result({'track': {'title': 'A', 'subtitle': 'B', 'url': url}}))

    async def test_long_metadata_keeps_full_labels_but_search_query_fits_catalog(self):
        result = _result({'track': {'title': 'T' * 300, 'subtitle': 'A' * 300}})
        self.assertEqual(result['query'], 'T' * 90 + ' ' + 'A' * 59)
        self.assertEqual(len(result['title']), 300)
        self.assertEqual(len(result['artist']), 300)

    async def test_failure_is_safe_and_retry_possible(self):
        provider = AsyncMock(side_effect=[RuntimeError('SECRET recording details'), {'matched': False}])
        service = RecognitionService(provider=provider)
        with patch('player.recognition._decode', AsyncMock(return_value=b'wav')):
            with self.assertRaises(RecognitionError) as caught:
                await service.recognize(b'anything')
            self.assertEqual(caught.exception.status, 503)
            self.assertNotIn('SECRET', str(caught.exception))
            self.assertEqual(await service.recognize(b'anything'), {'matched': False})

    async def test_timeout_maps_to_retryable_status(self):
        with patch('player.recognition._decode', AsyncMock(side_effect=TimeoutError)):
            with self.assertRaises(RecognitionError) as caught:
                await RecognitionService().recognize(b'anything')
        self.assertEqual((caught.exception.code, caught.exception.status), ('timeout', 504))

    async def test_global_concurrency_and_cancellation_release(self):
        gate = asyncio.Event()
        async def blocked(_):
            await gate.wait()
        service = RecognitionService(provider=blocked)
        with patch('player.recognition._decode', AsyncMock(return_value=b'wav')):
            task = asyncio.create_task(service.recognize(b'anything'))
            await asyncio.sleep(0)
            with self.assertRaises(RecognitionError) as caught:
                await service.recognize(b'other')
            self.assertEqual(caught.exception.code, 'busy')
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertFalse(service._busy)

    @unittest.skipUnless(shutil.which('ffmpeg'), 'ffmpeg required')
    async def test_real_decoder_bounds_and_wav_output(self):
        result = await _decode(recording())
        with wave.open(io.BytesIO(result)) as wav:
            self.assertEqual((wav.getnchannels(), wav.getframerate(), wav.getnframes()), (1, 16000, 48000))
        for seconds, code in [(1, 'invalid_audio'), (17, 'audio_too_long')]:
            with self.assertRaises(RecognitionError) as caught:
                await _decode(recording(seconds))
            self.assertEqual(caught.exception.code, code)
        with self.assertRaises(RecognitionError):
            await _decode(b'RIFF' + b'\0' * 4 + b'WAVEcorrupt')

    async def test_all_browser_formats_are_recognized_by_magic(self):
        self.assertEqual(_format(b'\x1aE\xdf\xa3data'), 'matroska')
        self.assertEqual(_format(b'\x00\x00\x00\x18ftypM4A '), 'mov')
        self.assertEqual(_format(b'ID3data'), 'mp3')
        self.assertEqual(_format(b'OggSdata'), 'ogg')
