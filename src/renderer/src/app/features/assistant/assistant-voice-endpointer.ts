import {
  BargeInThresholdOptions,
  computeBargeThreshold,
  PLAYBACK_ACTIVE_EPS,
  SILENCE_RMS,
} from '../speech/barge-in-threshold';

/** One mic buffer, with what the assistant was playing while it was recorded. */
export interface VoiceFrame {
  samples: Float32Array;
  ms: number;
  rms: number;
  playbackRms: number;
  /** The assistant's voice is audible (or between two sentences). */
  assistantSpeaking: boolean;
}

export type VoiceEvent =
  | { type: 'begin'; overAssistant: boolean }
  | { type: 'end'; chunks: Float32Array[] }
  /** The sound was too short to be speech. */
  | { type: 'discard' };

/** Speech this long, in a quiet room, starts an utterance. */
const ONSET_MS = 120;
/** Speech this long over the assistant interrupts it; with one buffer of delay it stays under 250 ms. */
const BARGE_ONSET_MS = 170;
/** A dip between syllables that does not restart the onset count. */
const ONSET_GAP_MS = 90;
/** Audio kept from before the onset, so the first (often unvoiced) sound is not cut. */
const PRE_ROLL_MS = 300;
/** Shorter over the assistant: what came before is mostly its own echo. */
const BARGE_PRE_ROLL_MS = 120;
/** Less voiced sound than this is a click, a cough or a key press. */
const MIN_VOICED_MS = 250;
const MAX_UTTERANCE_MS = 60_000;

/** Silence that ends an utterance. The talk-mode default (2 s) feels like the assistant is not listening. */
const MIN_SILENCE_MS = 500;
const MAX_SILENCE_MS = 900;

/** With echo cancellation little of the assistant's voice is left in the mic, so the user need not shout. */
const ECHO_CANCELLED_BARGE: BargeInThresholdOptions = { ratio: 0.35, margin: 0.01, maxThreshold: 0.05 };
/** The canceller has to hear the speakers for a moment before it works; until then assume it does not. */
const ECHO_WARM_UP_MS = 1000;
/** The echo reaches the mic after the playback meter moved on, so the playback level fades slowly. */
const PLAYBACK_DECAY_MS = 250;

/** Room noise above the fixed floor (a fan, auto gain) must not count as endless speech. */
const NOISE_START = 0.004;
const NOISE_RATIO = 3;
const NOISE_MAX_FLOOR = 0.06;
/** Quieter than the onset level still counts as speech once it began. */
const RELEASE_RATIO = 0.7;

export function endpointSilenceMs(configuredSec: number | undefined): number {
  const ms = typeof configuredSec === 'number' && configuredSec > 0 ? configuredSec * 1000 : MAX_SILENCE_MS;
  return Math.min(MAX_SILENCE_MS, Math.max(MIN_SILENCE_MS, ms));
}

/** Decides from loudness alone when the user starts and stops talking. Pure: time comes from the frames. */
export class VoiceEndpointer {
  silenceMs = MAX_SILENCE_MS;

  private recent: { samples: Float32Array; ms: number }[] = [];
  private utterance: Float32Array[] | null = null;
  private overAssistant = false;
  private utteranceMs = 0;
  private voicedMs = 0;
  private silentMs = 0;

  private runVoicedMs = 0;
  /** Time since the first voiced buffer of the current run, dips included. */
  private runMs = 0;
  private gapMs = 0;

  private playbackLevel = 0;
  private playedMs = 0;
  private noise = NOISE_START;
  private loud = false;

  constructor(private readonly echoCancelled: boolean) {}

  get hearing(): boolean {
    return this.utterance !== null;
  }

  /** The last buffer was loud enough to be the user, whether or not an utterance has begun. */
  get voiceNow(): boolean {
    return this.loud;
  }

  push(frame: VoiceFrame): VoiceEvent | null {
    this.playbackLevel = Math.max(
      frame.playbackRms,
      this.playbackLevel * Math.exp(-frame.ms / PLAYBACK_DECAY_MS),
    );
    if (frame.playbackRms > PLAYBACK_ACTIVE_EPS) {
      this.playedMs += frame.ms;
    }
    this.loud = frame.rms > this.threshold();
    this.learnNoise(frame);
    return this.utterance ? this.pushToUtterance(this.utterance, frame) : this.pushToOnset(frame);
  }

  private pushToOnset(frame: VoiceFrame): VoiceEvent | null {
    this.recent.push({ samples: frame.samples, ms: frame.ms });
    if (this.loud) {
      this.runVoicedMs += frame.ms;
      this.runMs += frame.ms;
      this.gapMs = 0;
    } else if (this.runMs > 0) {
      this.runMs += frame.ms;
      this.gapMs += frame.ms;
      if (this.gapMs > ONSET_GAP_MS) {
        this.clearRun();
      }
    }

    if (this.loud && this.runVoicedMs >= (frame.assistantSpeaking ? BARGE_ONSET_MS : ONSET_MS)) {
      this.keepRecent(this.runMs + (frame.assistantSpeaking ? BARGE_PRE_ROLL_MS : PRE_ROLL_MS));
      this.utterance = this.recent.map((r) => r.samples);
      this.utteranceMs = this.recent.reduce((sum, r) => sum + r.ms, 0);
      this.voicedMs = this.runVoicedMs;
      this.silentMs = 0;
      this.overAssistant = frame.assistantSpeaking;
      this.recent = [];
      this.clearRun();
      return { type: 'begin', overAssistant: this.overAssistant };
    }
    this.keepRecent(this.runMs + PRE_ROLL_MS);
    return null;
  }

  private pushToUtterance(utterance: Float32Array[], frame: VoiceFrame): VoiceEvent | null {
    utterance.push(frame.samples);
    this.utteranceMs += frame.ms;
    if (this.loud) {
      this.voicedMs += frame.ms;
      this.silentMs = 0;
    } else {
      this.silentMs += frame.ms;
    }
    if (this.silentMs < this.silenceMs && this.utteranceMs < MAX_UTTERANCE_MS) {
      return null;
    }
    this.utterance = null;
    // A word that already interrupted the assistant ("stop") is always worth reading.
    return this.voicedMs >= MIN_VOICED_MS || this.overAssistant
      ? { type: 'end', chunks: utterance }
      : { type: 'discard' };
  }

  private threshold(): number {
    const floor = Math.max(SILENCE_RMS, Math.min(this.noise * NOISE_RATIO, NOISE_MAX_FLOOR));
    const trusted = this.echoCancelled && this.playedMs >= ECHO_WARM_UP_MS;
    return computeBargeThreshold(this.playbackLevel, {
      ...(trusted ? ECHO_CANCELLED_BARGE : {}),
      silenceRms: this.utterance ? floor * RELEASE_RATIO : floor,
    });
  }

  /** Follows the quietest recent sound: down at once, up slowly, and slower still while someone talks. */
  private learnNoise(frame: VoiceFrame): void {
    if (this.playbackLevel > PLAYBACK_ACTIVE_EPS) {
      return;
    }
    const rate = frame.rms < this.noise ? 0.3 : Math.min(1, frame.ms / (this.utterance ? 15_000 : 3000));
    this.noise += (frame.rms - this.noise) * rate;
  }

  private keepRecent(ms: number): void {
    let total = this.recent.reduce((sum, r) => sum + r.ms, 0);
    while (this.recent.length > 1 && total - this.recent[0].ms >= ms) {
      total -= this.recent.shift()!.ms;
    }
  }

  private clearRun(): void {
    this.runVoicedMs = 0;
    this.runMs = 0;
    this.gapMs = 0;
  }
}
