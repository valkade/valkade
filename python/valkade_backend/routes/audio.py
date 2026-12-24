"""Audio transcription and text-to-speech routes."""

from __future__ import annotations

import asyncio
import logging
import os
import tempfile
from typing import AsyncIterator

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from valkade_backend.audio.transcribe import get_openai_client, preload_whisper, transcribe_whisper
from valkade_backend.tts.kokoro import preload_kokoro, synthesize_wav_bytes, validate_voice_name
from valkade_backend.session.schemas import TtsRequest, VoiceWarmRequest
from valkade_backend.session import state
logger = logging.getLogger('valkade.http.routes.audio')

router = APIRouter()

_TTS_SYNTHESIS_LOCK = asyncio.Lock()
_warm_task: asyncio.Task[None] | None = None


async def _warm(request: VoiceWarmRequest) -> None:
    steps = []
    if request.transcribe:
        steps.append(('Whisper', preload_whisper))
    if request.voice:
        voice = request.voice
        steps.append(('Kokoro', lambda: preload_kokoro(voice)))
    for name, load in steps:
        try:
            await asyncio.to_thread(load)
        except Exception as exc:
            # Not installed, or broken: the first real use reports it to the user.
            logger.info('%s not preloaded: %s', name, exc)


@router.post('/voice/warm')
async def warm_voice(request: VoiceWarmRequest) -> dict[str, bool]:
    """Start loading the local speech engines and return at once."""
    global _warm_task
    if _warm_task is None or _warm_task.done():
        _warm_task = asyncio.create_task(_warm(request))
    return {'ok': True}


@router.post('/transcribe')
async def transcribe(request: Request) -> dict[str, str]:
    """Accept raw WAV bytes, transcribe via configured provider, return { text }."""
    audio_bytes = await request.body()
    if not audio_bytes:
        return {'text': ''}

    provider = state.runtime_config.audio.provider
    if provider == 'disabled':
        raise HTTPException(status_code=400, detail='Audio transcription is disabled in Settings.')

    with tempfile.NamedTemporaryFile(delete=False, suffix='.wav') as temp_file:
        temp_file.write(audio_bytes)
        temp_path = temp_file.name

    try:
        if provider == 'whisper':
            try:
                text = await asyncio.to_thread(transcribe_whisper, temp_path)
            except RuntimeError as exc:
                logger.warning('Whisper transcription unavailable: %s', exc)
                raise HTTPException(status_code=503, detail=str(exc)) from exc
            except Exception as exc:
                logger.warning('Whisper transcription failed: %s', exc)
                raise HTTPException(
                    status_code=502, detail=f'Transcription failed: {exc}'
                ) from exc
            return {'text': text}
        if provider == 'openai':
            client = get_openai_client()
            with open(temp_path, 'rb') as audio_file:
                try:
                    transcript = client.audio.transcriptions.create(
                        file=audio_file, model=state.runtime_config.audio.model
                    )
                except Exception as exc:
                    logger.warning('OpenAI transcription failed: %s', exc)
                    raise HTTPException(
                        status_code=502, detail=f'Transcription failed: {exc}'
                    ) from exc
            return {'text': getattr(transcript, 'text', '') or ''}
        raise HTTPException(status_code=500, detail=f'Unsupported audio provider: {provider}')
    finally:
        try:
            os.remove(temp_path)
        except OSError:
            pass


@router.post('/tts')
async def tts(http_request: Request, request: TtsRequest) -> StreamingResponse:
    """Synthesize speech with local Kokoro TTS and stream WAV audio bytes."""
    try:
        validate_voice_name(request.voice)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with _TTS_SYNTHESIS_LOCK:
        if await http_request.is_disconnected():
            return StreamingResponse(
                iter([]),
                media_type='audio/wav',
                headers={'Cache-Control': 'no-store'},
            )

        loop = asyncio.get_running_loop()
        try:
            wav = await loop.run_in_executor(
                None,
                lambda: synthesize_wav_bytes(request.text, request.voice, request.speed),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            # Missing optional Kokoro install — point at Dependencies window.
            logger.warning('Kokoro TTS unavailable: %s', exc)
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except Exception as exc:
            logger.warning('Kokoro TTS failed: %s', exc)
            raise HTTPException(status_code=503, detail=f'TTS synthesis failed: {exc}') from exc

    chunk_size = 65_536

    async def wav_iter() -> AsyncIterator[bytes]:
        for i in range(0, len(wav), chunk_size):
            yield wav[i : i + chunk_size]

    return StreamingResponse(
        wav_iter(),
        media_type='audio/wav',
        headers={'Cache-Control': 'no-store'},
    )
