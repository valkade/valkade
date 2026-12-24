import { ipcMain, type WebContents } from 'electron';
import { assertTrustedVoiceRenderer } from '../assert-trusted-renderer';
import { mainState } from '../../state';
import { loadConfig } from '../../config/load-save';
import { pythonControlFetch } from '../../python/http-client';
import { registerTtsStreamToken } from '../../protocol/nemo-tts';
import { streamTtsResponseToIpcPackets } from '../../tts/stream-response-to-packets';
import { fetchTtsResponse } from '../../tts/fetch';
import { warmVoiceEngines } from '../../tts/warm-voice';

function ipcAudioPayloadToBuffer(payload: unknown): Buffer {
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    return Buffer.from(payload);
  }
  if (payload != null && ArrayBuffer.isView(payload)) {
    const view = payload as ArrayBufferView;
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  }
  throw new Error('Invalid audio payload from renderer');
}

/** Each window numbers its own streams, so its keys carry the window too. */
function ttsStreamKeyPrefix(sender: WebContents): string {
  return `ipc:${sender.id}:`;
}

/** Stop one window's speech; the other window keeps talking. */
function abortTtsStreamsOf(sender: WebContents): void {
  const prefix = ttsStreamKeyPrefix(sender);
  for (const [key, controller] of [...mainState.ttsStreamControllers]) {
    if (key.startsWith(prefix)) {
      controller.abort();
      mainState.ttsStreamControllers.delete(key);
    }
  }
}

/**
 * - `voice-claim` — this window's microphone was turned on: turn the other's off, preload the engines.
 * - `transcribe` — POST WAV bytes to Python `/transcribe`.
 * - `tts-stream-start` / `abort` — stream WAV chunks over IPC (`tts-stream-packet`).
 * - `tts-stream-register` — reserve a `nemo-tts://` URL backed by protocol handler.
 */
export function registerAudioTtsIpc(): void {
  // Two open microphones would both hear the user and both answer: the latest one wins.
  ipcMain.on('voice-claim', (event) => {
    try {
      assertTrustedVoiceRenderer(event);
    } catch {
      return;
    }
    for (const win of [mainState.mainWindow, mainState.assistantWindow]) {
      if (win && !win.isDestroyed() && win.webContents !== event.sender) {
        win.webContents.send('voice-claimed-elsewhere');
      }
    }
    void warmVoiceEngines();
  });

  ipcMain.handle('transcribe', async (event, payload: unknown) => {
    assertTrustedVoiceRenderer(event);
    const audio = ipcAudioPayloadToBuffer(payload);
    if (audio.length < 100) {
      throw new Error('Recording was too short or empty; check microphone input.');
    }
    const res = await pythonControlFetch('/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: audio,
    });
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Transcription service returned non-JSON (${res.status})`);
    }
    if (!res.ok) {
      const detail =
        data &&
        typeof data === 'object' &&
        'detail' in data &&
        (typeof (data as { detail: unknown }).detail === 'string' ||
          typeof (data as { detail: unknown }).detail === 'number')
          ? String((data as { detail: string | number }).detail)
          : res.statusText || `HTTP ${res.status}`;
      throw new Error(detail);
    }
    const text =
      data && typeof data === 'object' && 'text' in data && typeof (data as { text: unknown }).text === 'string'
        ? (data as { text: string }).text
        : '';
    return text;
  });

  ipcMain.handle('tts-stream-abort', (event) => {
    try {
      assertTrustedVoiceRenderer(event);
    } catch {
      return { ok: false, error: 'Untrusted IPC sender' };
    }
    abortTtsStreamsOf(event.sender);
    return { ok: true };
  });

  ipcMain.handle(
    'tts-stream-start',
    async (
      event,
      payload: { text: string; voice: string; speed: number; seq: number; instructions?: string },
    ) => {
      try {
        assertTrustedVoiceRenderer(event);
      } catch {
        return { ok: false, error: 'Untrusted IPC sender' };
      }
      const { text, voice, speed, seq, instructions } = payload;
      const wc = event.sender;
      const key = `${ttsStreamKeyPrefix(wc)}${seq}`;
      const ac = new AbortController();
      mainState.ttsStreamControllers.set(key, ac);
      const signal = ac.signal;
      const abortWithWindow = (): void => ac.abort();
      wc.once('destroyed', abortWithWindow);

      void (async () => {
        try {
          const config = await loadConfig();
          const res = await fetchTtsResponse(
            config.audioTranscription,
            { text, voice, speed, instructions },
            signal,
          );
          await streamTtsResponseToIpcPackets(res, wc, seq, signal);
        } catch (e: unknown) {
          if (signal.aborted) {
            try {
              wc.send('tts-stream-packet', { kind: 'end', seq });
            } catch {
              // ignore
            }
            return;
          }
          const message = e instanceof Error ? e.message : String(e);
          if (!wc.isDestroyed()) {
            wc.send('tts-stream-packet', { kind: 'error', seq, message });
          }
        } finally {
          wc.removeListener('destroyed', abortWithWindow);
          if (mainState.ttsStreamControllers.get(key) === ac) {
            mainState.ttsStreamControllers.delete(key);
          }
        }
      })();

      return { ok: true };
    },
  );

  ipcMain.handle(
    'tts-stream-register',
    (event, payload: { text: string; voice: string; speed: number; instructions?: string }) => {
      try {
        assertTrustedVoiceRenderer(event);
      } catch {
        return { url: '' };
      }
      const id = registerTtsStreamToken(payload.text, payload.voice, payload.speed, payload.instructions);
      return { url: `nemo-tts://electron/stream/${id}` };
    },
  );
}
