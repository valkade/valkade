/** Failures in words for the user: what is wrong, and what to do. */

/** `ipcRenderer.invoke` wraps the real message. */
function plainMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(?:\w*Error):\s*/, '').trim();
}

function backendDown(message: string): boolean {
  return /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(message);
}

const BACKEND_NOT_READY = 'ValkAde is still starting up. Wait a moment, then try again.';

export const MIC_LOST = 'The microphone was disconnected. Plug it in, then turn voice on again.';
export const SPEECH_RECOGNITION_OFF =
  'Speech recognition is turned off. Choose a provider in Settings → Audio, then turn voice on again.';

export function micProblem(error: unknown): string {
  switch ((error as Error | null)?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'ValkAde may not use the microphone. Allow it in your system’s privacy settings, then turn voice on again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Connect one, then turn voice on again.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone could not be opened. Close other apps that use it, then turn voice on again.';
    default:
      return 'The microphone could not be opened. Check it in Settings → Audio, then turn voice on again.';
  }
}

/** Null when the failure is not worth telling (a recording too short to hold speech). */
export function transcriptionProblem(error: unknown): { text: string; openDependencies: boolean } | null {
  const message = plainMessage(error);
  if (/too short or empty/i.test(message)) {
    return null;
  }
  if (message.includes('Dependencies')) {
    return {
      text: /model/i.test(message)
        ? 'The speech recognition model is not downloaded. Download it in the Dependencies window, then say that again.'
        : 'Speech recognition is not installed. Install Whisper STT in the Dependencies window, then say that again.',
      openDependencies: true,
    };
  }
  if (backendDown(message)) {
    return { text: BACKEND_NOT_READY, openDependencies: false };
  }
  if (/disabled in Settings/i.test(message)) {
    return { text: SPEECH_RECOGNITION_OFF, openDependencies: false };
  }
  if (/api key|\b401\b/i.test(message)) {
    return {
      text: 'Speech recognition was refused. Check the API key in Settings → Audio, then say that again.',
      openDependencies: false,
    };
  }
  return {
    text: 'Your speech could not be turned into text. Say it again, or check Settings → Audio.',
    openDependencies: false,
  };
}

export function speechProblem(error: unknown, remote: boolean): string {
  if (remote) {
    return 'The reply could not be spoken. Check the speech server in Settings → Audio.';
  }
  const message = plainMessage(error);
  if (backendDown(message)) {
    return `The reply could not be spoken: ${BACKEND_NOT_READY}`;
  }
  // The local engine answers 503 when it is not installed, and 400 for a voice it does not know.
  return /\b503\b/.test(message)
    ? 'The reply could not be spoken. Check that Kokoro TTS is installed in the Dependencies window.'
    : 'The reply could not be spoken. Check the voice in Settings → Audio.';
}
