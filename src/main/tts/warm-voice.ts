import { DEFAULT_TTS_PROVIDER } from '../../shared';
import { loadConfig } from '../config/load-save';
import { pythonControlFetch } from '../python/http-client';
import { getSidecarStartupState, onSidecarStartupStateChange } from '../python/sidecar-status';
import { mainState } from '../state';

/**
 * Load the local speech engines before they are needed: loading them on the first word costs about
 * ten seconds. Python skips the ones that are not installed, or already loaded.
 */
export async function warmVoiceEngines(): Promise<void> {
  if (getSidecarStartupState() !== 'ready') {
    return;
  }
  try {
    const audio = (await loadConfig()).audioTranscription;
    const transcribe = audio.provider === 'whisper';
    const speak = (audio.ttsProvider ?? DEFAULT_TTS_PROVIDER) === 'kokoro';
    if (!transcribe && !speak) {
      return;
    }
    await pythonControlFetch('/voice/warm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcribe, voice: speak ? audio.ttsVoice : null }),
    });
  } catch (err) {
    // Only a head start: the engines still load when they are first used.
    console.warn('[Voice] Could not preload the speech engines:', err instanceof Error ? err.message : err);
  }
}

/** The backend can become ready, or restart after an install, while the assistant is already open. */
export function keepAssistantVoiceWarm(): void {
  onSidecarStartupStateChange(() => {
    if (mainState.assistantWindow && !mainState.assistantWindow.isDestroyed()) {
      void warmVoiceEngines();
    }
  });
}
