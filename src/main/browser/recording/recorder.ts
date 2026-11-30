/**
 * Visual-timeline recording of a browser tab: inputs from both actors, navigations, network
 * metadata and throttled frames. Interfaces plus the no-op; see `jsonl-recorder.ts`.
 */
import type { NativeImage } from 'electron';
import type { BrowserActor, BrowserControlState } from '../../../shared/browser/browser-ipc';

/** Input summary: never raw text unless the recorder is configured to keep typed text. */
export interface RecordedInput {
  kind: 'mouse' | 'wheel' | 'key' | 'text';
  type?: string;
  x?: number;
  y?: number;
  key?: string;
  text?: string;
}

export type RecordEvent =
  | { kind: 'input'; actor: BrowserActor; input: RecordedInput }
  | { kind: 'navigation'; url: string; title?: string; httpStatus?: number }
  | { kind: 'network'; method: string; url: string; status: number; resourceType: string; fromCache: boolean; error?: string }
  | { kind: 'control'; control: BrowserControlState }
  | { kind: 'agent-action'; action: string; detail?: string }
  | { kind: 'notice'; message: string };

export interface BrowserRecorder {
  readonly active: boolean;
  record(event: RecordEvent): void;
  /** Called on paints; implementations throttle. */
  sampleFrame(image: NativeImage): void;
  close(): Promise<void>;
}

export interface BrowserRecorderFactory {
  forTab(tabId: string): BrowserRecorder;
}

export const NOOP_RECORDER: BrowserRecorder = {
  active: false,
  record: () => undefined,
  sampleFrame: () => undefined,
  close: async () => undefined,
};

export const NOOP_RECORDER_FACTORY: BrowserRecorderFactory = { forTab: () => NOOP_RECORDER };

/** `https://host/path` with the query collapsed: enough for a timeline, no tokens. */
export function redactUrlForRecord(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol;
    return `${u.origin}${u.pathname}${u.search ? '?…' : ''}`;
  } catch {
    return '';
  }
}
