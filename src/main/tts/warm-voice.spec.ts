import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: 'ready',
  audio: { provider: 'whisper', ttsProvider: 'kokoro', ttsVoice: 'af_heart' } as Record<string, string>,
  fetch: vi.fn(async () => ({ ok: true })),
  changed: null as (() => void) | null,
  main: { assistantWindow: null as { isDestroyed: () => boolean } | null },
}));
vi.mock('../config/load-save', () => ({ loadConfig: async () => ({ audioTranscription: mocks.audio }) }));
vi.mock('../python/http-client', () => ({ pythonControlFetch: mocks.fetch }));
vi.mock('../python/sidecar-status', () => ({
  getSidecarStartupState: () => mocks.state,
  onSidecarStartupStateChange: (listener: () => void) => (mocks.changed = listener),
}));
vi.mock('../state', () => ({ mainState: mocks.main }));

import { keepAssistantVoiceWarm, warmVoiceEngines } from './warm-voice';

const sent = () => mocks.fetch.mock.calls.map((c) => JSON.parse((c as unknown as [string, { body: string }])[1].body));

describe('warmVoiceEngines', () => {
  beforeEach(() => {
    mocks.fetch.mockClear();
    mocks.state = 'ready';
    mocks.audio = { provider: 'whisper', ttsProvider: 'kokoro', ttsVoice: 'af_heart' };
    mocks.main.assistantWindow = null;
  });

  it('loads only the engines that run locally', async () => {
    await warmVoiceEngines();
    mocks.audio = { provider: 'openai', ttsProvider: 'kokoro', ttsVoice: 'bf_emma' };
    await warmVoiceEngines();
    mocks.audio = { provider: 'disabled', ttsProvider: 'openai-compatible', ttsVoice: 'x' };
    await warmVoiceEngines();
    expect(sent()).toEqual([
      { transcribe: true, voice: 'af_heart' },
      { transcribe: false, voice: 'bf_emma' },
    ]);
  });

  it('waits for the backend, and never fails the caller', async () => {
    mocks.state = 'starting';
    await warmVoiceEngines();
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.state = 'ready';
    mocks.fetch.mockRejectedValueOnce(new Error('gone'));
    await expect(warmVoiceEngines()).resolves.toBeUndefined();
  });

  it('follows a backend restart only while the assistant is open', async () => {
    keepAssistantVoiceWarm();
    mocks.changed?.();
    await new Promise((r) => setTimeout(r));
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.main.assistantWindow = { isDestroyed: () => false };
    mocks.changed?.();
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
  });
});
