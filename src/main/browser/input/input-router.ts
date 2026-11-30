/**
 * The single path every input takes into a tab, from the user's canvas or from the agent. That
 * makes arbitration (user input while the agent drives = take-over) and recording one place.
 */
import type { BrowserActor } from '../../../shared/browser/browser-ipc';
import type { BrowserInputEvent, BrowserModifier } from '../../../shared/browser/browser-input';
import { BrowserAgentError } from '../browser-errors';
import type { BrowserRecorder, RecordedInput } from '../recording/recorder';
import type { ControlArbiter, ControlLease } from './control-arbiter';
import { translateInput, type ElectronInput } from './input-translate';

/** webContents surface the router needs (fakeable in tests). */
export interface InputTarget {
  isDestroyed(): boolean;
  sendInputEvent(event: ElectronInput): void;
  copy(): void;
  cut(): void;
  paste(): void;
  selectAll(): void;
  undo(): void;
  redo(): void;
  insertText(text: string): Promise<void>;
}

export interface AgentPointerState {
  x: number;
  y: number;
  pressed: boolean;
  clickSeq: number;
}

export interface InputRouterDeps {
  arbiter: ControlArbiter;
  platform: NodeJS.Platform;
  recorder(tabId: string): BrowserRecorder | null;
  includeTypedText(): boolean;
  /** Agent pointer moved/clicked (the view draws a simulated cursor so the user sees where it acts). */
  onAgentPointer?(tabId: string, pointer: AgentPointerState): void;
}

/** Key presses typed one by one; longer text is inserted in one go after this many characters. */
const MAX_KEYED_CHARS = 256;

function takesOver(event: BrowserInputEvent): boolean {
  switch (event.kind) {
    case 'mouse':
      return event.type === 'down';
    case 'wheel':
    case 'text':
      return true;
    case 'key':
      return event.type === 'down';
  }
}

export class InputRouter {
  private readonly agentPointers = new Map<string, AgentPointerState>();

  constructor(private readonly deps: InputRouterDeps) {
    deps.arbiter.onRevoke((lease) => {
      const prev = this.agentPointers.get(lease.tabId);
      if (prev?.pressed) {
        const next: AgentPointerState = { ...prev, pressed: false };
        this.agentPointers.set(lease.tabId, next);
        this.deps.onAgentPointer?.(lease.tabId, { ...next });
      }
    });
  }

  /** Last known agent pointer state for a tab, in rounded page DIP coordinates. */
  agentPointer(tabId: string): AgentPointerState | null {
    const state = this.agentPointers.get(tabId);
    return state ? { ...state } : null;
  }

  /** Drop per-tab pointer state when a tab closes. */
  forgetTab(tabId: string): void {
    this.agentPointers.delete(tabId);
  }

  /** User input from the canvas. While the agent drives, a real action takes over and is swallowed. */
  async dispatchUser(tabId: string, target: InputTarget, event: BrowserInputEvent): Promise<void> {
    if (this.deps.arbiter.state(tabId).mode === 'agent') {
      if (takesOver(event)) this.deps.arbiter.takeOver(tabId, 'user-input');
      return;
    }
    await this.apply(tabId, target, event, 'user');
  }

  /** Agent input under a live lease (checked before every synthetic event). */
  async dispatchAgent(tabId: string, target: InputTarget, lease: ControlLease, event: BrowserInputEvent): Promise<void> {
    this.deps.arbiter.assertLease(tabId, lease.id);
    if (event.kind === 'mouse' || event.kind === 'wheel') {
      const prev = this.agentPointers.get(tabId);
      const x = Math.round(event.x);
      const y = Math.round(event.y);
      let pressed = prev?.pressed ?? false;
      let clickSeq = prev?.clickSeq ?? 0;
      if (event.kind === 'mouse') {
        if (event.type === 'down') {
          pressed = true;
          clickSeq += 1;
        } else if (event.type === 'up') {
          pressed = false;
        } else if (event.type === 'move') {
          pressed = event.buttons.length > 0;
        }
      }
      const next: AgentPointerState = { x, y, pressed, clickSeq };
      this.agentPointers.set(tabId, next);
      this.deps.onAgentPointer?.(tabId, { ...next });
    }
    await this.apply(tabId, target, event, 'agent');
  }

  /** Type `text` as the agent: key events per character, astral/long tails via insertText. */
  async typeText(tabId: string, target: InputTarget, lease: ControlLease, text: string, modifiers: BrowserModifier[] = []): Promise<void> {
    const chars = [...text];
    let index = 0;
    for (; index < chars.length && index < MAX_KEYED_CHARS; index++) {
      const ch = chars[index]!;
      this.deps.arbiter.assertLease(tabId, lease.id);
      if (ch.codePointAt(0)! > 0xffff || ch === '\n' || ch === '\t') {
        if (ch === '\n' || ch === '\t') {
          const key = ch === '\n' ? 'Enter' : 'Tab';
          await this.apply(tabId, target, { kind: 'key', type: 'down', key, code: key, modifiers, repeat: false }, 'agent');
          await this.apply(tabId, target, { kind: 'key', type: 'up', key, code: key, modifiers, repeat: false }, 'agent');
        } else {
          await this.apply(tabId, target, { kind: 'text', text: ch }, 'agent');
        }
        continue;
      }
      await this.apply(tabId, target, { kind: 'key', type: 'down', key: ch, code: '', modifiers, repeat: false }, 'agent');
      await this.apply(tabId, target, { kind: 'key', type: 'up', key: ch, code: '', modifiers, repeat: false }, 'agent');
    }
    if (index < chars.length) {
      this.deps.arbiter.assertLease(tabId, lease.id);
      await this.apply(tabId, target, { kind: 'text', text: chars.slice(index).join('') }, 'agent');
    }
  }

  private async apply(tabId: string, target: InputTarget, event: BrowserInputEvent, actor: BrowserActor): Promise<void> {
    // A torn-down page must not let an agent click/type report success.
    if (target.isDestroyed()) throw new BrowserAgentError('UNAVAILABLE', 'The tab was closed or reloaded; take a new snapshot.');
    for (const step of translateInput(event, this.deps.platform)) {
      if (step.kind === 'event') target.sendInputEvent(step.event);
      else if (step.kind === 'edit') target[step.command]();
      else await target.insertText(step.text);
    }
    const recorder = this.deps.recorder(tabId);
    if (recorder?.active) recorder.record({ kind: 'input', actor, input: this.summarize(event) });
  }

  private summarize(event: BrowserInputEvent): RecordedInput {
    const keepText = this.deps.includeTypedText();
    switch (event.kind) {
      case 'mouse':
        return { kind: 'mouse', type: event.type, x: Math.round(event.x), y: Math.round(event.y) };
      case 'wheel':
        return { kind: 'wheel', x: Math.round(event.x), y: Math.round(event.y) };
      case 'key':
        return { kind: 'key', type: event.type, key: [...event.key].length === 1 && !keepText ? '•' : event.key };
      case 'text':
        return { kind: 'text', text: keepText ? event.text : '•'.repeat(Math.min(32, [...event.text].length)) };
    }
  }
}
