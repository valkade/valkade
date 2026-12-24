import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronService } from '../../core/electron.service';
import { TtsPlaybackService } from '../../core/tts-playback.service';
import { AssistantVoiceService } from './assistant-voice.service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

class FakeTrack extends EventTarget {
  stopped = false;
  stop = () => void (this.stopped = true);
  getSettings = () => ({ echoCancellation: true });
}

function fakeStream() {
  const track = new FakeTrack();
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}

function fakeNode() {
  return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, onaudioprocess: null as null | ((e: unknown) => void) };
}

class FakeContext {
  static all: FakeContext[] = [];
  state = 'running';
  sampleRate = 48_000;
  destination = {};
  processor = fakeNode();
  source = fakeNode();
  close = vi.fn(async () => {});
  resume = vi.fn(async () => {});
  createMediaStreamSource = () => this.source;
  createScriptProcessor = () => this.processor;
  createGain = () => fakeNode();
  constructor() {
    FakeContext.all.push(this);
  }
}

function setup(audio: Record<string, unknown> = {}) {
  FakeContext.all = [];
  const config = {
    audioTranscription: { provider: 'whisper', ttsProvider: 'kokoro', talkInputDeviceId: 'default', ...audio },
  };
  const config$ = new Subject<unknown>();
  const electron = {
    config$,
    loadConfig: vi.fn(async (): Promise<unknown> => config),
    transcribe: vi.fn(async (_wav: ArrayBuffer) => 'hello there'),
    openDependenciesWindow: vi.fn(),
  };
  /** Every clip asked for, and the clip playing now. */
  const said: string[] = [];
  let playing: ReturnType<typeof deferred<boolean>> | null = null;
  const tts = {
    rms: 0,
    synthesizeClip: vi.fn(async (text: string): Promise<Uint8Array> => {
      said.push(text);
      return new Uint8Array([1]);
    }),
    playClip: vi.fn(() => {
      playing = deferred<boolean>();
      return playing.promise;
    }),
    silenceNow: vi.fn(async () => {
      playing?.resolve(false);
      playing = null;
    }),
    getInstantPlaybackRms: () => (playing ? tts.rms : 0),
  };
  const stream = fakeStream();
  const getUserMedia = vi.fn(async (_c: MediaStreamConstraints): Promise<unknown> => stream);
  vi.stubGlobal('AudioContext', FakeContext);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });

  TestBed.configureTestingModule({
    providers: [
      { provide: ElectronService, useValue: electron },
      { provide: TtsPlaybackService, useValue: tts },
    ],
  });
  const voice = TestBed.inject(AssistantVoiceService);
  const heard: string[] = [];
  const onInterrupt = vi.fn();
  voice.onUtterance = (text) => heard.push(text);
  voice.onInterrupt = onInterrupt;

  const mic = (ms: number, rms: number): void => {
    const processor = FakeContext.all.at(-1)!.processor;
    const samples = new Float32Array(2048).fill(rms);
    for (let t = 0; t < ms; t += 2048 / 48) {
      processor.onaudioprocess?.({
        inputBuffer: { numberOfChannels: 1, length: samples.length, getChannelData: () => samples },
      });
    }
  };
  const endClip = async (): Promise<void> => {
    const clip = playing;
    playing = null;
    clip!.resolve(true);
    await settle();
  };
  return { voice, electron, config, config$, tts, stream, getUserMedia, said, heard, onInterrupt, mic, endClip };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AssistantVoiceService microphone', () => {
  it('starts once, asks for a cleaned-up signal and releases everything on stop', async () => {
    const t = setup({ talkInputDeviceId: 'usb' });
    const first = t.voice.start();
    expect(t.voice.state()).toBe('starting');
    expect(t.voice.start()).toBe(first);
    await first;
    expect(t.voice.state()).toBe('listening');
    expect(t.getUserMedia).toHaveBeenCalledTimes(1);
    expect(t.getUserMedia.mock.calls[0][0].audio).toEqual({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      deviceId: { exact: 'usb' },
    });

    t.voice.stop();
    expect(t.voice.state()).toBe('off');
    expect(t.stream.track.stopped).toBe(true);
    expect(FakeContext.all[0].close).toHaveBeenCalled();
    expect(FakeContext.all[0].processor.onaudioprocess).toBeNull();
    expect(FakeContext.all[0].source.disconnect).toHaveBeenCalled();
  });

  it('releases a microphone that opens after stop, and a restart gets its own', async () => {
    const t = setup();
    const slow = deferred<unknown>();
    t.getUserMedia.mockImplementationOnce(() => slow.promise);
    const old = fakeStream();
    void t.voice.start();
    await settle();
    t.voice.stop();
    await t.voice.start();
    slow.resolve(old);
    await settle();
    expect(old.track.stopped).toBe(true);
    expect(t.stream.track.stopped).toBe(false);
    expect(t.voice.state()).toBe('listening');
    expect(FakeContext.all).toHaveLength(1);
  });

  it('opens nothing when stopped while settings load or the audio context wakes', async () => {
    const t = setup();
    const slow = deferred<unknown>();
    t.electron.loadConfig.mockImplementationOnce(() => slow.promise);
    void t.voice.start();
    t.voice.stop();
    slow.resolve(t.config);
    await settle();
    expect(t.getUserMedia).not.toHaveBeenCalled();

    const waking = deferred<void>();
    class Suspended extends FakeContext {
      override state = 'suspended';
      override resume = vi.fn(() => waking.promise);
    }
    vi.stubGlobal('AudioContext', Suspended);
    void t.voice.start();
    await settle();
    t.voice.stop();
    waking.resolve();
    await settle();
    expect(t.stream.track.stopped).toBe(true);
    expect(FakeContext.all[0].close).toHaveBeenCalled();
    expect(t.voice.state()).toBe('off');
  });

  it('releases the microphone when the service is destroyed', async () => {
    const t = setup();
    await t.voice.start();
    TestBed.resetTestingModule();
    expect(t.stream.track.stopped).toBe(true);
  });

  it('says what to do when the microphone is denied, missing or unplugged', async () => {
    const t = setup();
    t.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    await t.voice.start();
    expect(t.voice.state()).toBe('off');
    expect(t.voice.problem()).toContain('Allow it');

    t.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotFoundError' }));
    await t.voice.start();
    expect(t.voice.problem()).toContain('No microphone was found');

    await t.voice.start();
    expect(t.voice.problem()).toBeNull();
    t.stream.track.dispatchEvent(new Event('ended'));
    expect(t.voice.state()).toBe('off');
    expect(t.voice.problem()).toContain('disconnected');
  });

  it('falls back to the system microphone when the chosen one is gone', async () => {
    const t = setup({ talkInputDeviceId: 'usb' });
    t.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'OverconstrainedError' }));
    await t.voice.start();
    expect(t.voice.state()).toBe('listening');
    expect(t.getUserMedia.mock.calls[1][0].audio).not.toHaveProperty('deviceId');
  });

  it('moves to another microphone when the setting changes', async () => {
    const t = setup();
    await t.voice.start();
    const next = fakeStream();
    t.getUserMedia.mockResolvedValueOnce(next);
    t.config$.next({ audioTranscription: { ...t.config.audioTranscription, talkInputDeviceId: 'usb' } });
    expect(t.stream.track.stopped).toBe(true);
    await settle();
    expect(t.voice.state()).toBe('listening');
    expect(next.track.stopped).toBe(false);
  });
});

describe('AssistantVoiceService listening', () => {
  it('hears, transcribes and hands over an utterance', async () => {
    const t = setup();
    await t.voice.start();
    const text = deferred<string>();
    t.electron.transcribe.mockImplementationOnce(() => text.promise);
    t.mic(600, 0.08);
    expect(t.voice.state()).toBe('hearing');
    expect(t.voice.speaker()).toBe('you');
    t.mic(1000, 0.001);
    expect(t.voice.state()).toBe('transcribing');
    await settle();
    text.resolve(' open the tests ');
    await settle();
    expect(t.heard).toEqual(['open the tests']);
    expect(t.voice.state()).toBe('listening');
    expect(new Uint8Array(t.electron.transcribe.mock.calls[0][0]).slice(0, 4)).toEqual(new Uint8Array([82, 73, 70, 70]));
  });

  it('drops a transcription that finishes after stop', async () => {
    const t = setup();
    await t.voice.start();
    const text = deferred<string>();
    t.electron.transcribe.mockImplementationOnce(() => text.promise);
    t.mic(600, 0.08);
    t.mic(1000, 0.001);
    await settle();
    t.voice.stop();
    await t.voice.start();
    text.resolve('late');
    await settle();
    expect(t.heard).toEqual([]);
    expect(t.voice.state()).toBe('listening');
  });

  it('opens Dependencies once when recognition is missing, and recovers', async () => {
    const t = setup();
    await t.voice.start();
    t.electron.transcribe.mockRejectedValue(
      new Error("Error invoking remote method 'transcribe': Error: Whisper STT is not installed. Open Dependencies and download “Whisper STT”."),
    );
    for (let i = 0; i < 2; i++) {
      t.mic(600, 0.08);
      t.mic(1000, 0.001);
      await settle();
    }
    expect(t.voice.problem()).toContain('Install Whisper STT');
    expect(t.electron.openDependenciesWindow).toHaveBeenCalledTimes(1);
    expect(t.voice.state()).toBe('listening');

    t.electron.transcribe.mockResolvedValue('works');
    t.mic(600, 0.08);
    t.mic(1000, 0.001);
    await settle();
    expect(t.voice.problem()).toBeNull();
    expect(t.heard).toEqual(['works']);
  });
});

describe('AssistantVoiceService speaking', () => {
  it('speaks the first sentence while the reply is still streaming, each sentence once', async () => {
    const t = setup();
    await t.voice.start();
    const text = 'This is the first sentence of the reply. This is the se';
    t.voice.followReply('t1', text, false);
    t.voice.followReply('t1', text, false);
    await settle();
    expect(t.said).toEqual(['This is the first sentence of the reply.']);
    expect(t.voice.state()).toBe('speaking');
    t.tts.rms = 0.1;
    expect(t.voice.speaker()).toBe('assistant');

    const full = 'This is the first sentence of the reply. This is the second one.';
    t.voice.followReply('t1', full, false);
    t.voice.followReply('t1', full, true);
    t.voice.followReply('t1', full, true);
    await t.endClip();
    await t.endClip();
    expect(t.said).toEqual(['This is the first sentence of the reply.', 'This is the second one.']);
    expect(t.voice.state()).toBe('listening');
  });

  it('says a finished sentence when the reply pauses for a tool', async () => {
    const t = setup();
    await t.voice.start();
    vi.useFakeTimers();
    t.voice.followReply('t1', 'Let me look at the file.', false);
    expect(t.said).toEqual([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.said).toEqual(['Let me look at the file.']);
  });

  it('waits for the whole reply with a remote provider', async () => {
    const t = setup({ ttsProvider: 'openai-compatible' });
    await t.voice.start();
    t.voice.followReply('t1', 'One sentence. Another sentence. ', false);
    await settle();
    expect(t.said).toEqual([]);
    t.voice.followReply('t1', 'One sentence. Another sentence.', true);
    await settle();
    expect(t.said).toEqual(['One sentence. Another sentence.']);
  });

  it('is interrupted by talking over it and does not speak that turn again', async () => {
    const t = setup();
    await t.voice.start();
    t.tts.rms = 0.08;
    t.voice.followReply('t1', 'A long first sentence that is being spoken. More to come. And', false);
    await settle();
    t.mic(1500, 0.004);
    expect(t.voice.state()).toBe('speaking');
    t.mic(250, 0.1);
    expect(t.onInterrupt).toHaveBeenCalledTimes(1);
    expect(t.tts.silenceNow).toHaveBeenCalledTimes(1);
    expect(t.voice.state()).toBe('hearing');

    const before = t.said.length;
    t.voice.followReply('t1', 'A long first sentence that is being spoken. More to come. And more. Yes.', true);
    t.mic(400, 0.1);
    t.mic(1000, 0.001);
    await settle();
    expect(t.said).toHaveLength(before);
    expect(t.heard).toEqual(['hello there']);
    expect(t.voice.state()).toBe('listening');
  });

  it('switches to a new turn without mixing in the old one', async () => {
    const t = setup();
    await t.voice.start();
    const slow = deferred<Uint8Array>();
    t.tts.synthesizeClip.mockImplementationOnce(() => slow.promise);
    t.voice.followReply('t1', 'Old reply.', true);
    await settle();
    t.voice.followReply('t2', 'New reply.', true);
    slow.resolve(new Uint8Array([1]));
    await settle();
    t.voice.followReply('t1', 'Old reply.', true);
    await settle();
    expect(t.said).toEqual(['New reply.']);
    expect(t.tts.playClip).toHaveBeenCalledTimes(1);
  });

  it('holds a reply back while the user talks, and says it if that was only noise', async () => {
    const t = setup();
    await t.voice.start();
    t.electron.transcribe.mockResolvedValueOnce('');
    t.mic(400, 0.08);
    t.voice.followReply('t1', 'Here is the answer.', true);
    await settle();
    expect(t.tts.playClip).not.toHaveBeenCalled();
    t.mic(1000, 0.001);
    await settle();
    expect(t.tts.playClip).toHaveBeenCalledTimes(1);
    expect(t.onInterrupt).not.toHaveBeenCalled();
  });

  it('keeps listening when speech fails, and clears the problem when it works again', async () => {
    const t = setup();
    await t.voice.start();
    t.tts.synthesizeClip.mockRejectedValueOnce(new Error('TTS HTTP 503'));
    t.voice.followReply('t1', 'One sentence. And another.', true);
    await settle();
    expect(t.voice.state()).toBe('listening');
    expect(t.voice.problem()).toContain('Kokoro');
    expect(t.tts.playClip).not.toHaveBeenCalled();

    t.voice.followReply('t2', 'Works now.', true);
    await settle();
    await t.endClip();
    expect(t.voice.problem()).toBeNull();
  });

  it('does not speak while off, nor a reply that began then', async () => {
    const t = setup();
    t.voice.followReply('t1', 'Typed answer. ', false);
    await t.voice.start();
    t.voice.followReply('t1', 'Typed answer. With an end.', true);
    await settle();
    expect(t.said).toEqual([]);
    t.voice.followReply('t2', 'Spoken answer.', true);
    await settle();
    t.voice.stop();
    expect(t.voice.state()).toBe('off');
    expect(t.tts.silenceNow).toHaveBeenCalled();
  });
});
