import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: { sender: unknown }, payload?: unknown) => unknown;

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  signals: [] as AbortSignal[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler),
    on: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler),
  },
}));
vi.mock('../../config/load-save', () => ({ loadConfig: async () => ({ audioTranscription: {} }) }));
vi.mock('../../python/http-client', () => ({ pythonControlFetch: vi.fn() }));
vi.mock('../../protocol/nemo-tts', () => ({ registerTtsStreamToken: () => 'token' }));
vi.mock('../../tts/stream-response-to-packets', () => ({ streamTtsResponseToIpcPackets: vi.fn() }));
vi.mock('../../tts/fetch', () => ({
  fetchTtsResponse: (_config: unknown, _request: unknown, signal: AbortSignal) => {
    mocks.signals.push(signal);
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  },
}));

vi.mock('../../tts/warm-voice', () => ({ warmVoiceEngines: vi.fn() }));

import { mainState } from '../../state';
import { registerAudioTtsIpc } from './audio-tts';

function renderer(id: number) {
  return Object.assign(new EventEmitter(), { id, send: vi.fn(), isDestroyed: () => false });
}

function windowOf(webContents: unknown): never {
  return { isDestroyed: () => false, webContents } as never;
}

function call(channel: string, sender: unknown, payload?: unknown): unknown {
  return mocks.handlers.get(channel)!({ sender }, payload);
}

const speech = { text: 'hi', voice: 'v', speed: 1, seq: 1 };

describe('speech in two windows', () => {
  let main: ReturnType<typeof renderer>;
  let assistant: ReturnType<typeof renderer>;

  beforeEach(async () => {
    mocks.signals.length = 0;
    mainState.ttsStreamControllers.clear();
    main = renderer(1);
    assistant = renderer(2);
    mainState.mainWindow = windowOf(main);
    mainState.assistantWindow = windowOf(assistant);
    registerAudioTtsIpc();
    // Both number their streams from 1.
    await call('tts-stream-start', main, speech);
    await call('tts-stream-start', assistant, speech);
    await vi.waitFor(() => expect(mocks.signals).toHaveLength(2));
  });

  it('turns the other microphone off when one is turned on', () => {
    call('voice-claim', assistant);
    expect(main.send).toHaveBeenCalledWith('voice-claimed-elsewhere');
    expect(assistant.send).not.toHaveBeenCalledWith('voice-claimed-elsewhere');
    main.send.mockClear();
    call('voice-claim', renderer(9));
    expect(main.send).not.toHaveBeenCalled();
  });

  it("stops one window's speech and leaves the other's", async () => {
    expect(await call('tts-stream-abort', main)).toEqual({ ok: true });
    expect(mocks.signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it('stops the speech of a window that closes', () => {
    assistant.emit('destroyed');
    expect(mocks.signals.map((signal) => signal.aborted)).toEqual([false, true]);
  });

  it('refuses other windows', async () => {
    const other = renderer(3);
    expect(await call('tts-stream-start', other, speech)).toMatchObject({ ok: false });
    expect(await call('tts-stream-abort', other)).toMatchObject({ ok: false });
    await expect(call('transcribe', other, new ArrayBuffer(200))).rejects.toThrow('Untrusted IPC sender');
  });
});
