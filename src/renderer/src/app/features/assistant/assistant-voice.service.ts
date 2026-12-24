import { DestroyRef, inject, Injectable, NgZone, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  DEFAULT_KOKORO_TTS_VOICE,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TTS_PROVIDER,
  TTS_SPEECH_SPEED_DEFAULT,
  TTS_SPEECH_SPEED_MAX,
  TTS_SPEECH_SPEED_MIN,
  type AppConfig,
} from '@shared/index';
import { ElectronService } from '../../core/electron.service';
import { TtsPlaybackService } from '../../core/tts-playback.service';
import { encodeWav, mergePcmChunks } from '../speech/pcm-wav';
import { endpointSilenceMs, VoiceEndpointer } from './assistant-voice-endpointer';
import { LevelEnvelope, loudness } from './assistant-voice-level';
import { openMic, type Mic, type MicFrame } from './assistant-voice-mic';
import {
  MIC_LOST,
  micProblem,
  SPEECH_RECOGNITION_OFF,
  speechProblem,
  transcriptionProblem,
} from './assistant-voice-problems';
import { AssistantSpeaker } from './assistant-voice-speaker';

export type AssistantVoiceState = 'off' | 'starting' | 'listening' | 'hearing' | 'transcribing' | 'speaking';

type ProblemSource = 'mic' | 'transcription' | 'speech';

interface VoiceSettings {
  deviceId: string;
  silenceMs: number;
  recognitionOff: boolean;
  remoteSpeech: boolean;
  voice: string;
  speed: number;
  instructions: string;
}

/** A remote engine speaks a whole reply per request, so this is generous. */
const SYNTHESIS_TIMEOUT_MS = 90_000;
/** Below this the wave is flat and nobody's. */
const AUDIBLE_LEVEL = 0.02;

function voiceSettings(config: AppConfig | null): VoiceSettings {
  const audio = config?.audioTranscription;
  const remoteSpeech = (audio?.ttsProvider ?? DEFAULT_TTS_PROVIDER) === 'openai-compatible';
  const speed = audio?.ttsSpeechSpeed;
  return {
    deviceId: audio?.talkInputDeviceId || 'default',
    silenceMs: endpointSilenceMs(audio?.talkSilenceThresholdSeconds),
    recognitionOff: audio?.provider === 'disabled',
    remoteSpeech,
    voice: audio?.ttsVoice?.trim() || (remoteSpeech ? DEFAULT_OPENAI_TTS_VOICE : DEFAULT_KOKORO_TTS_VOICE),
    speed:
      typeof speed === 'number' && Number.isFinite(speed)
        ? Math.min(TTS_SPEECH_SPEED_MAX, Math.max(TTS_SPEECH_SPEED_MIN, speed))
        : TTS_SPEECH_SPEED_DEFAULT,
    instructions: audio?.ttsDefaultInstructions?.trim() || '',
  };
}

/**
 * The assistant window's voice: microphone in, spoken replies out, and one loudness value for the
 * wave. The mic stays on while it speaks, so the user can interrupt by talking.
 */
@Injectable({ providedIn: 'root' })
export class AssistantVoiceService {
  readonly state = signal<AssistantVoiceState>('off');
  /** What went wrong last, in words for the user; null when fine. */
  readonly problem = signal<string | null>(null);

  /** Set by the window: a finished utterance, as text. */
  onUtterance: ((text: string) => void) | null = null;
  /** Set by the window: the user started talking over the assistant. */
  onInterrupt: (() => void) | null = null;

  private readonly electron = inject(ElectronService);
  private readonly tts = inject(TtsPlaybackService);
  private readonly zone = inject(NgZone);

  private readonly speech = new AssistantSpeaker(
    {
      synthesize: (text, mood) => this.synthesize(text, mood),
      play: (wav) => this.tts.playClip(wav),
      silence: () => this.tts.silenceNow(),
    },
    {
      changed: () => this.refreshState(),
      spoke: () => this.clearProblem('speech'),
      failed: (error) => {
        console.error('Assistant speech failed:', error);
        this.setProblem('speech', speechProblem(error, this.settings.remoteSpeech));
      },
    },
  );

  private settings = voiceSettings(null);
  /** The start in progress or done; null while the voice is off. */
  private started: Promise<void> | null = null;
  /** Changes on every start and stop: work begun under another one is void. */
  private session = 0;
  /** Changes when the mic must be another one, within a session too. */
  private micRun = 0;
  private mic: Mic | null = null;
  private endpointer: VoiceEndpointer | null = null;

  /** Utterances are read one after the other, so they arrive in the order they were said. */
  private transcriptions: Promise<void> = Promise.resolve();
  private transcribing = 0;
  private offeredDependencies = false;

  private readonly problems = new Map<ProblemSource, string>();
  private readonly envelope = new LevelEnvelope();
  private micRms = 0;
  private lastSpeaker: 'you' | 'assistant' | null = null;

  constructor() {
    this.electron.config$.pipe(takeUntilDestroyed()).subscribe((config) => {
      if (this.started) {
        this.applySettings(config);
      }
    });
    inject(DestroyRef).onDestroy(() => this.stop());
  }

  /** Turn the microphone on and speak replies from now on. */
  start(): Promise<void> {
    return untracked(() => {
      if (!this.started) {
        this.problems.clear();
        this.showProblem();
        this.offeredDependencies = false;
        const session = ++this.session;
        this.started = this.zone.runOutsideAngular(() => this.open(session));
        this.refreshState();
      }
      return this.started;
    });
  }

  stop(): void {
    untracked(() => {
      if (!this.started) {
        return;
      }
      this.shutDown();
      this.problems.clear();
      this.showProblem();
    });
  }

  /** Speak a reply as it streams: call with the text so far, then once with `done`. */
  followReply(turnId: string, textSoFar: string, done: boolean): void {
    untracked(() => {
      if (this.started) {
        this.zone.runOutsideAngular(() => this.speech.follow(turnId, textSoFar, done));
      } else {
        this.speech.skip(turnId);
      }
    });
  }

  stopSpeaking(): void {
    untracked(() => this.speech.stop());
  }

  /** Loudness now, 0 to 1. Read once per animation frame. */
  level(): number {
    const source = this.voiceNow();
    if (source) {
      this.lastSpeaker = source;
    }
    const rms = source === 'you' ? this.micRms : source === 'assistant' ? this.tts.getInstantPlaybackRms() : 0;
    return this.envelope.update(loudness(rms), performance.now());
  }

  /** Whose voice {@link level} is. */
  speaker(): 'you' | 'assistant' | null {
    const level = this.level();
    // While the wave falls back to flat it is still the voice that just ended.
    return this.voiceNow() ?? (level > AUDIBLE_LEVEL ? this.lastSpeaker : null);
  }

  private async open(session: number): Promise<void> {
    let config: AppConfig | null = null;
    try {
      config = await this.electron.loadConfig();
    } catch (error) {
      console.error('Assistant voice: settings could not be read, using defaults:', error);
    }
    if (session !== this.session) {
      return;
    }
    this.useSettings(voiceSettings(config));
    if (this.settings.recognitionOff) {
      this.fail(SPEECH_RECOGNITION_OFF);
      return;
    }
    await this.openMicrophone();
  }

  /** Replaces the open microphone, if any. */
  private async openMicrophone(): Promise<void> {
    this.closeMicrophone();
    const run = this.micRun;
    const stale = (): boolean => run !== this.micRun;
    try {
      const mic = await openMic(
        this.settings.deviceId,
        stale,
        (frame) => this.onFrame(frame),
        () => {
          if (!stale()) {
            this.fail(MIC_LOST);
          }
        },
      );
      if (!mic) {
        return;
      }
      if (stale()) {
        mic.close();
        return;
      }
      this.mic = mic;
      this.endpointer = new VoiceEndpointer(mic.echoCancelled);
      this.endpointer.silenceMs = this.settings.silenceMs;
      this.refreshState();
    } catch (error) {
      if (!stale()) {
        console.error('Assistant voice: microphone failed:', error);
        this.fail(micProblem(error));
      }
    }
  }

  private closeMicrophone(): void {
    this.micRun++;
    this.mic?.close();
    this.mic = null;
    this.endpointer = null;
    this.micRms = 0;
  }

  /** Off, because of a problem that stays readable. */
  private fail(text: string): void {
    this.shutDown();
    this.setProblem('mic', text);
  }

  private shutDown(): void {
    this.session++;
    this.started = null;
    this.closeMicrophone();
    this.transcribing = 0;
    this.transcriptions = Promise.resolve();
    this.speech.stop();
    this.speech.hold(false);
    this.refreshState();
  }

  private applySettings(config: AppConfig): void {
    const previous = this.settings;
    this.useSettings(voiceSettings(config));
    // Before the first microphone is open, `open` still reads the settings itself.
    if (!this.mic) {
      return;
    }
    if (this.settings.recognitionOff) {
      this.fail(SPEECH_RECOGNITION_OFF);
    } else if (this.settings.deviceId !== previous.deviceId) {
      this.zone.runOutsideAngular(() => void this.openMicrophone());
      this.updateHold();
      this.refreshState();
    }
  }

  private useSettings(settings: VoiceSettings): void {
    this.settings = settings;
    this.speech.oneShot = settings.remoteSpeech;
    if (this.endpointer) {
      this.endpointer.silenceMs = settings.silenceMs;
    }
  }

  /** Runs for every mic buffer, outside Angular's zone. */
  private onFrame(frame: MicFrame): void {
    const endpointer = this.endpointer;
    if (!endpointer || !this.mic) {
      return;
    }
    this.micRms = frame.rms;
    const event = endpointer.push({
      ...frame,
      playbackRms: this.tts.getInstantPlaybackRms(),
      assistantSpeaking: this.speech.playing,
    });
    if (!event) {
      return;
    }
    if (event.type === 'end') {
      this.transcribe(event.chunks, this.mic.sampleRate);
    }
    this.updateHold();
    if (event.type === 'begin' && event.overAssistant) {
      this.speech.stop();
      this.refreshState();
      this.zone.run(() => this.onInterrupt?.());
      return;
    }
    this.refreshState();
  }

  private transcribe(chunks: Float32Array[], sampleRate: number): void {
    const session = this.session;
    this.transcribing++;
    const read = async (): Promise<void> => {
      if (session !== this.session) {
        return;
      }
      let text = '';
      try {
        text = (await this.electron.transcribe(encodeWav(mergePcmChunks(chunks), sampleRate))).trim();
        if (session === this.session) {
          this.clearProblem('transcription');
        }
      } catch (error) {
        if (session === this.session) {
          this.onTranscriptionFailed(error);
        }
      }
      if (session !== this.session) {
        return;
      }
      this.transcribing--;
      // Recognisers answer noise with a lone dot or note sign.
      const said = /[\p{L}\p{N}]/u.test(text);
      if (said) {
        // A reply held back while the user talked is outdated now.
        this.speech.stop();
      }
      this.updateHold();
      this.refreshState();
      if (said) {
        this.zone.run(() => this.onUtterance?.(text));
      }
    };
    this.transcriptions = this.transcriptions
      .then(read)
      .catch((error) => console.error('Assistant voice: utterance handler failed:', error));
  }

  private onTranscriptionFailed(error: unknown): void {
    console.error('Assistant voice: transcription failed:', error);
    const problem = transcriptionProblem(error);
    if (!problem) {
      return;
    }
    this.setProblem('transcription', problem.text);
    // Once per start: every sentence said meanwhile would open it again.
    if (problem.openDependencies && !this.offeredDependencies) {
      this.offeredDependencies = true;
      this.electron.openDependenciesWindow();
    }
  }

  private updateHold(): void {
    this.speech.hold(!!this.endpointer?.hearing || this.transcribing > 0);
  }

  private async synthesize(text: string, mood: string): Promise<Uint8Array> {
    const { voice, speed, instructions } = this.settings;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.tts.synthesizeClip(text, voice, speed, mood || instructions),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('The speech engine did not answer')), SYNTHESIS_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private voiceNow(): 'you' | 'assistant' | null {
    if (this.endpointer?.hearing) {
      return 'you';
    }
    if (this.speech.playing) {
      return 'assistant';
    }
    return this.endpointer?.voiceNow ? 'you' : null;
  }

  private refreshState(): void {
    const next = this.currentState();
    untracked(() => {
      if (this.state() !== next) {
        this.zone.run(() => this.state.set(next));
      }
    });
  }

  private currentState(): AssistantVoiceState {
    if (!this.started) {
      return 'off';
    }
    if (!this.mic) {
      return 'starting';
    }
    if (this.endpointer?.hearing) {
      return 'hearing';
    }
    if (this.speech.playing) {
      return 'speaking';
    }
    return this.transcribing > 0 ? 'transcribing' : 'listening';
  }

  private setProblem(source: ProblemSource, text: string): void {
    this.problems.delete(source);
    this.problems.set(source, text);
    this.showProblem();
  }

  private clearProblem(source: ProblemSource): void {
    if (this.problems.delete(source)) {
      this.showProblem();
    }
  }

  /** The newest one that still stands. */
  private showProblem(): void {
    const text = [...this.problems.values()].at(-1) ?? null;
    untracked(() => {
      if (this.problem() !== text) {
        this.zone.run(() => this.problem.set(text));
      }
    });
  }
}
