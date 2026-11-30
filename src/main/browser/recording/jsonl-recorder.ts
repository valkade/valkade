/**
 * Recording to disk: `<userData>/browser-recordings/<tabId>-<startTs>/events.jsonl` plus
 * `frames/NNNNNN.jpg` (≤960 px wide, throttled). Typed text is masked unless configured.
 * Retention and the replay viewer come later; this only writes.
 */
import { createWriteStream, mkdirSync, writeFile, type WriteStream } from 'node:fs';
import * as path from 'node:path';
import type { NativeImage } from 'electron';
import type { BrowserRecordingSettings } from '../../../shared/browser/browser-settings';
import type { BrowserRecorder, BrowserRecorderFactory, RecordEvent } from './recorder';

const FRAME_MAX_WIDTH = 960;
const FRAME_QUALITY = 60;

export class JsonlBrowserRecorder implements BrowserRecorder {
  readonly active = true;
  private readonly stream: WriteStream;
  private readonly framesDir: string;
  private frameSeq = 0;
  private lastFrameAt = 0;
  private closed = false;

  constructor(readonly dir: string, tabId: string, private readonly settings: BrowserRecordingSettings, private readonly now: () => number = Date.now) {
    this.framesDir = path.join(dir, 'frames');
    mkdirSync(this.framesDir, { recursive: true });
    this.stream = createWriteStream(path.join(dir, 'events.jsonl'), { flags: 'a' });
    this.stream.on('error', () => {
      this.closed = true;
    });
    this.write({ v: 1, tabId, startedAt: new Date(this.now()).toISOString() });
  }

  record(event: RecordEvent): void {
    this.write({ t: this.now(), ...event });
  }

  sampleFrame(image: NativeImage): void {
    const now = this.now();
    if (this.closed || now - this.lastFrameAt < this.settings.frameIntervalMs) return;
    this.lastFrameAt = now;
    const { width } = image.getSize();
    const scaled = width > FRAME_MAX_WIDTH ? image.resize({ width: FRAME_MAX_WIDTH, quality: 'good' }) : image;
    const name = `${String(++this.frameSeq).padStart(6, '0')}.jpg`;
    writeFile(path.join(this.framesDir, name), scaled.toJPEG(FRAME_QUALITY), () => undefined);
    this.write({ t: now, kind: 'frame', file: `frames/${name}` });
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise((resolve) => this.stream.end(() => resolve()));
  }

  private write(value: unknown): void {
    if (this.closed) return;
    this.stream.write(`${JSON.stringify(value)}\n`);
  }
}

export class JsonlRecorderFactory implements BrowserRecorderFactory {
  constructor(private readonly root: () => string, private readonly settings: () => BrowserRecordingSettings) {}

  forTab(tabId: string): BrowserRecorder {
    const dir = path.join(this.root(), `${tabId}-${Date.now()}`);
    return new JsonlBrowserRecorder(dir, tabId, this.settings());
  }
}
