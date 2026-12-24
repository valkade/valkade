import { TestBed } from '@angular/core/testing';
import { NEVER } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronService } from '../../core/electron.service';
import { TtsPlaybackService } from '../../core/tts-playback.service';
import { micBufferSize } from './assistant-voice-mic';

/** The clip API of the shared TTS service, which only the assistant window uses. */
class FakeAudio extends EventTarget {
  static last: FakeAudio;
  readyState = 4;
  paused = true;
  ended = false;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly src: string) {
    super();
    FakeAudio.last = this;
  }
  play = async (): Promise<void> => void (this.paused = false);
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    queueMicrotask(() => this.dispatchEvent(new Event('pause')));
  }
  finish(): void {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
    this.ended = true;
    this.onended?.();
  }
}

class FakeContext {
  state = 'running';
  destination = {};
  createAnalyser = () => ({
    fftSize: 0,
    connect: () => {},
    getFloatTimeDomainData: (data: Float32Array) => data.fill(0.1),
  });
  createMediaElementSource = () => ({ connect: () => {}, disconnect: () => {} });
}

describe('TtsPlaybackService clips', () => {
  let tts: TtsPlaybackService;
  let aborted: () => void;

  beforeEach(() => {
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('AudioContext', FakeContext);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:clip');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const abortTtsStream = () => new Promise<void>((resolve) => (aborted = resolve));
    TestBed.configureTestingModule({
      providers: [{ provide: ElectronService, useValue: { ttsStream$: NEVER, abortTtsStream } }],
    });
    tts = TestBed.inject(TtsPlaybackService);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('plays a clip to its end and measures it meanwhile', async () => {
    const played = tts.playClip(new Uint8Array([1]));
    expect(tts.getInstantPlaybackRms()).toBeCloseTo(0.1);
    FakeAudio.last.finish();
    expect(await played).toBe(true);
    expect(tts.getInstantPlaybackRms()).toBe(0);
  });

  it('goes silent before the main process confirms the abort', async () => {
    const played = tts.playClip(new Uint8Array([1]));
    let ready = false;
    const silenced = tts.silenceNow().then(() => (ready = true));
    expect(FakeAudio.last.paused).toBe(true);
    expect(tts.getInstantPlaybackRms()).toBe(0);
    expect(await played).toBe(false);
    expect(ready).toBe(false);
    aborted();
    await silenced;
    expect(ready).toBe(true);
  });

  it('reports a clip that cannot play', async () => {
    const played = tts.playClip(new Uint8Array([1]));
    FakeAudio.last.onerror!();
    expect(await played).toBe(false);
    expect(await tts.playClip(new Uint8Array())).toBe(false);
  });
});

describe('micBufferSize', () => {
  it('stays under 47 ms at any sample rate', () => {
    expect([16_000, 44_100, 48_000, 96_000].map(micBufferSize)).toEqual([512, 2048, 2048, 4096]);
  });
});
