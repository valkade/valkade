"""Local Kokoro-82M text-to-speech."""

from valkade_backend.tts.kokoro.synthesize import (
    lang_code_for_voice,
    preload_kokoro,
    synthesize_wav_bytes,
    validate_voice_name,
)

__all__ = [
    'lang_code_for_voice',
    'preload_kokoro',
    'synthesize_wav_bytes',
    'validate_voice_name',
]
