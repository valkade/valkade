import { spokenText, unsaidSentences } from './assistant-voice-text';

/** Synthesis and playback, one clip at a time. */
export interface SpeechOutput {
  synthesize(text: string, mood: string): Promise<Uint8Array>;
  /** False when the clip was cut, empty or could not play. */
  play(wav: Uint8Array): Promise<boolean>;
  /** Stop everything at once; settles when new speech may start. */
  silence(): Promise<void>;
}

export interface SpeakerListener {
  /** `playing` changed. */
  changed(): void;
  /** A clip was heard to its end. */
  spoke(): void;
  /** The rest of this turn is not spoken. */
  failed(error: unknown): void;
}

/** Speech starts with one sentence; a very short one takes the next along. */
const FIRST_BATCH_CHARS = 60;
/** Later clips are longer: they are made while the one before plays, and sound more natural. */
const NEXT_BATCH_CHARS = 400;
/** No new text for this long: a finished sentence at the end is said without waiting for the next one. */
const PAUSED_MS = 500;
const REMEMBERED_TURNS = 200;

interface SpokenTurn {
  id: string;
  text: string;
  done: boolean;
  /** Sentences handed to synthesis. */
  said: string[];
  waiting: string[];
  mood: string;
}

/** Speaks one reply at a time, sentence by sentence, while it is still being written. */
export class AssistantSpeaker {
  /**
   * The provider wants a reply as one request (the remote TTS setting does), so nothing is said
   * before the reply is complete.
   */
  oneShot = false;

  private turn: SpokenTurn | null = null;
  /** Turns that must not be spoken (again): stopped, failed, or left for a newer one. */
  private readonly closed = new Set<string>();
  /** Changes whenever running work must stop. */
  private run = 0;
  private running = false;
  private isPlaying = false;
  private next: Promise<Uint8Array> | null = null;
  private quiet: Promise<void> = Promise.resolve();
  private pauseTimer: ReturnType<typeof setTimeout> | undefined;
  private held = false;
  private release: (() => void) | null = null;

  constructor(
    private readonly output: SpeechOutput,
    private readonly listener: SpeakerListener,
  ) {}

  /** From the first clip until the last one queued has ended. */
  get playing(): boolean {
    return this.isPlaying;
  }

  follow(turnId: string, text: string, done: boolean): void {
    if (this.closed.has(turnId)) {
      return;
    }
    if (this.turn?.id !== turnId) {
      this.stop();
      this.turn = { id: turnId, text: '', done: false, said: [], waiting: [], mood: '' };
    }
    const turn = this.turn!;
    if (turn.done || (turn.text === text && !done)) {
      return;
    }
    turn.text = text;
    turn.done = done;
    clearTimeout(this.pauseTimer);
    if (!done) {
      this.pauseTimer = setTimeout(() => this.read(turn, 'paused'), PAUSED_MS);
    }
    this.read(turn, done ? 'done' : 'streaming');
  }

  /** Fall silent and never speak the current turn again. */
  stop(): void {
    clearTimeout(this.pauseTimer);
    if (this.turn) {
      this.close(this.turn.id);
      this.turn = null;
    }
    if (!this.running) {
      return;
    }
    this.run++;
    this.running = false;
    this.next = null;
    this.quiet = this.output.silence().catch(() => {});
    this.wake();
    this.setPlaying(false);
  }

  /** Never speak this turn; for replies that went by while the voice was off. */
  skip(turnId: string): void {
    if (this.turn?.id === turnId) {
      this.stop();
    }
    this.close(turnId);
  }

  /** While held, no new clip starts: the user is talking. */
  hold(held: boolean): void {
    this.held = held;
    if (!held) {
      this.wake();
    }
  }

  private read(turn: SpokenTurn, phase: 'streaming' | 'paused' | 'done'): void {
    if (turn !== this.turn || (this.oneShot && phase !== 'done')) {
      return;
    }
    const spoken = spokenText(turn.text, phase);
    turn.mood = spoken.mood || turn.mood;
    turn.waiting = unsaidSentences(spoken.sentences, turn.said);
    if (!turn.waiting.length) {
      return;
    }
    if (this.running) {
      if (this.isPlaying) {
        this.prepareNext(turn);
      }
      return;
    }
    this.running = true;
    void this.speak(turn, ++this.run);
  }

  private async speak(turn: SpokenTurn, run: number): Promise<void> {
    try {
      await this.quiet;
      if (run !== this.run) {
        return;
      }
      this.prepareNext(turn);
      while (this.next) {
        const wav = await this.next;
        if (run !== this.run) {
          return;
        }
        while (this.held) {
          await new Promise<void>((resolve) => (this.release = resolve));
          if (run !== this.run) {
            return;
          }
        }
        this.next = null;
        this.setPlaying(true);
        if (run !== this.run) {
          return;
        }
        const played = this.output.play(wav);
        this.prepareNext(turn);
        const heard = await played;
        if (run !== this.run) {
          return;
        }
        if (!heard) {
          throw new Error('The audio could not be played');
        }
        this.listener.spoke();
        if (run !== this.run) {
          return;
        }
        this.prepareNext(turn);
      }
      this.running = false;
      this.setPlaying(false);
    } catch (error) {
      if (run === this.run) {
        this.stop();
        this.listener.failed(error);
      }
    }
  }

  /** Start making the next clip, unless one is under way or nothing is waiting. */
  private prepareNext(turn: SpokenTurn): void {
    if (this.next || !turn.waiting.length) {
      return;
    }
    const limit = this.oneShot ? Infinity : turn.said.length ? NEXT_BATCH_CHARS : FIRST_BATCH_CHARS;
    let batch = turn.waiting.shift()!;
    turn.said.push(batch);
    while (turn.waiting.length && batch.length + 1 + turn.waiting[0].length <= limit) {
      const sentence = turn.waiting.shift()!;
      turn.said.push(sentence);
      batch += ` ${sentence}`;
    }
    this.next = this.output.synthesize(batch, turn.mood);
    // Awaited later; a failure before that is not an unhandled one.
    this.next.catch(() => {});
  }

  private setPlaying(playing: boolean): void {
    if (playing !== this.isPlaying) {
      this.isPlaying = playing;
      this.listener.changed();
    }
  }

  private wake(): void {
    const release = this.release;
    this.release = null;
    release?.();
  }

  private close(turnId: string): void {
    this.closed.add(turnId);
    if (this.closed.size > REMEMBERED_TURNS) {
      this.closed.delete(this.closed.values().next().value!);
    }
  }
}
