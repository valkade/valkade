/**
 * Renderer input (DOM vocabulary) → Electron `sendInputEvent` events. Pure, so the mapping is
 * tested without Chromium. Coordinates are CSS px of the page viewport (OSR input is DIP).
 *
 * Mouse events also carry their screen position (`globalX`/`globalY`); without it Chromium reports
 * `screenX`/`screenY` as 0,0 for every event, which no real mouse produces and bot checks
 * (Cloudflare Turnstile) reject. Tab windows sit at 0,0 in every frame (see `screenOverride` in
 * `cdp-session.ts`), so the screen position equals the page position.
 */
import type { InputEvent, KeyboardInputEvent, MouseInputEvent, MouseWheelInputEvent } from 'electron';
import type { BrowserInputEvent, BrowserModifier, BrowserMouseButton } from '../../../shared/browser/browser-input';

export type ElectronInput = MouseInputEvent | MouseWheelInputEvent | KeyboardInputEvent;

/** One translated step: a synthetic event, an editing command, or text inserted as-is. */
export type TranslatedInput =
  | { kind: 'event'; event: ElectronInput }
  | { kind: 'edit'; command: 'copy' | 'cut' | 'paste' | 'selectAll' | 'undo' | 'redo' }
  | { kind: 'insert'; text: string };

type ElectronModifier = NonNullable<InputEvent['modifiers']>[number];

const NAMED_KEYS: Record<string, string> = {
  Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Escape: 'Escape', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Shift: 'Shift', Control: 'Control', Alt: 'Alt', Meta: 'Meta', CapsLock: 'Capslock', NumLock: 'Numlock',
  ContextMenu: 'ContextMenu', PrintScreen: 'PrintScreen', Pause: 'Pause', ScrollLock: 'Scrolllock',
};

const MAC_EDIT: Record<string, TranslatedInput & { kind: 'edit' }> = {
  c: { kind: 'edit', command: 'copy' },
  x: { kind: 'edit', command: 'cut' },
  v: { kind: 'edit', command: 'paste' },
  a: { kind: 'edit', command: 'selectAll' },
};

const BUTTON_HELD: Record<BrowserMouseButton, ElectronModifier> = {
  left: 'leftbuttondown',
  middle: 'middlebuttondown',
  right: 'rightbuttondown',
};

function modifiers(mods: readonly BrowserModifier[], extra: ElectronModifier[] = []): ElectronModifier[] {
  return [...mods, ...extra];
}

/** A single user-perceived character (incl. astral code points); not a named key like "Enter". */
function isPrintable(key: string): boolean {
  return [...key].length === 1;
}

const AGENT_KEY_ALIASES: Readonly<Record<string, string>> = {
  space: ' ',
  spacebar: ' ',
  esc: 'Escape',
  return: 'Enter',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  del: 'Delete',
};

const NAMED_KEYS_LOWER: Readonly<Record<string, string>> = Object.fromEntries(
  Object.keys(NAMED_KEYS).map((k) => [k.toLowerCase(), k]),
);

const AGENT_MODIFIER_ALIASES: Readonly<Record<string, BrowserModifier>> = {
  shift: 'shift',
  ctrl: 'control',
  control: 'control',
  alt: 'alt',
  option: 'alt',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  super: 'meta',
};

/** Normalize a key name supplied by the agent to a DOM `KeyboardEvent.key`, or null if unsupported. */
export function normalizeAgentKey(raw: string): string | null {
  if (!raw || raw.length > 32) return null;
  if (raw === ' ') return ' ';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const aliased = AGENT_KEY_ALIASES[lower];
  if (aliased) return aliased;
  const named = NAMED_KEYS_LOWER[lower];
  if (named) return named;
  const fMatch = /^f([1-9]|1\d|2[0-4])$/i.exec(trimmed);
  if (fMatch) return `F${fMatch[1]}`;
  if (isPrintable(trimmed) && !/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return trimmed;
  return null;
}

/** Normalize a list of modifier names supplied by the agent, or null if any entry is invalid. */
export function normalizeAgentModifiers(raw: readonly unknown[]): BrowserModifier[] | null {
  const out: BrowserModifier[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const mod = AGENT_MODIFIER_ALIASES[item.trim().toLowerCase()];
    if (!mod) return null;
    if (!out.includes(mod)) out.push(mod);
  }
  return out;
}

/**
 * Shortcuts the agent may never press: OS clipboard access (could paste passwords or overwrite the
 * user's clipboard) and window/DevTools shortcuts.
 */
export function blockedAgentKeyReason(key: string, mods: readonly BrowserModifier[]): string | null {
  const lower = key.toLowerCase();
  const primary = mods.includes('control') || mods.includes('meta');
  if (primary && (lower === 'c' || lower === 'v' || lower === 'x')) {
    return 'Clipboard shortcuts are blocked for the agent.';
  }
  if (key === 'Insert' && (mods.includes('shift') || mods.includes('control'))) {
    return 'Clipboard shortcuts are blocked for the agent.';
  }
  if (key === 'F12' || (lower === 'i' && ((mods.includes('control') && mods.includes('shift')) || (mods.includes('meta') && mods.includes('alt'))))) {
    return 'DevTools shortcuts are blocked for the agent.';
  }
  if ((key === 'F4' && mods.includes('alt')) || (lower === 'q' && mods.includes('meta')) || (primary && (lower === 'w' || lower === 'n' || lower === 't'))) {
    return 'Window shortcuts are blocked for the agent.';
  }
  return null;
}

/** Electron accelerator name for a DOM key, or null for keys it cannot express. */
export function electronKeyCode(key: string, code: string): string | null {
  if (NAMED_KEYS[key]) return NAMED_KEYS[key]!;
  if (/^F([1-9]|1\d|2[0-4])$/.test(key)) return key;
  if (key === ' ') return 'Space';
  if (key === '+') return 'Plus';
  if (/^Numpad\d$/.test(code) && /^\d$/.test(key)) return `num${key}`;
  if (isPrintable(key)) return key;
  return null;
}

export function translateInput(input: BrowserInputEvent, platform: NodeJS.Platform): TranslatedInput[] {
  switch (input.kind) {
    case 'mouse': {
      const held = input.buttons.map((b) => BUTTON_HELD[b]);
      const type = ({ down: 'mouseDown', up: 'mouseUp', move: 'mouseMove', enter: 'mouseEnter', leave: 'mouseLeave' } as const)[input.type];
      const event: MouseInputEvent = {
        type,
        x: Math.round(input.x),
        y: Math.round(input.y),
        globalX: Math.round(input.x),
        globalY: Math.round(input.y),
        ...(input.type === 'down' || input.type === 'up' ? { button: input.button } : {}),
        clickCount: Math.max(0, Math.min(3, input.clickCount)),
        modifiers: modifiers(input.modifiers, held),
      };
      return [{ kind: 'event', event }];
    }
    case 'wheel': {
      // DOM deltaY > 0 scrolls down; Chromium's wheel delta is positive for scrolling up.
      const event: MouseWheelInputEvent = {
        type: 'mouseWheel',
        x: Math.round(input.x),
        y: Math.round(input.y),
        globalX: Math.round(input.x),
        globalY: Math.round(input.y),
        deltaX: -input.deltaX || 0,
        deltaY: -input.deltaY || 0,
        wheelTicksX: -input.deltaX / 120 || 0,
        wheelTicksY: -input.deltaY / 120 || 0,
        canScroll: true,
        modifiers: modifiers(input.modifiers),
      };
      return [{ kind: 'event', event }];
    }
    case 'text':
      return input.text ? [{ kind: 'insert', text: input.text }] : [];
    case 'key': {
      const mods = input.modifiers;
      const lower = input.key.toLowerCase();
      if (platform === 'darwin' && input.type === 'down' && mods.includes('meta') && !mods.includes('control')) {
        if (MAC_EDIT[lower]) return [MAC_EDIT[lower]!];
        if (lower === 'z') return [{ kind: 'edit', command: mods.includes('shift') ? 'redo' : 'undo' }];
      }
      const keyCode = electronKeyCode(input.key, input.code);
      if (!keyCode) return [];
      const extra: ElectronModifier[] = input.repeat ? ['isautorepeat'] : [];
      if (/^Numpad/.test(input.code)) extra.push('iskeypad');
      if (input.type === 'up') {
        return [{ kind: 'event', event: { type: 'keyUp', keyCode, modifiers: modifiers(mods, extra) } }];
      }
      const steps: TranslatedInput[] = [{ kind: 'event', event: { type: 'keyDown', keyCode, modifiers: modifiers(mods, extra) } }];
      // AltGr on Windows arrives as Control+Alt and still types a character.
      const altGr = platform === 'win32' && mods.includes('control') && mods.includes('alt');
      const shortcut = (mods.includes('control') || mods.includes('meta')) && !altGr;
      if (isPrintable(input.key) && !shortcut) {
        steps.push({ kind: 'event', event: { type: 'char', keyCode: input.key, modifiers: modifiers(mods, extra) } });
      } else if (input.key === 'Enter' && !shortcut) {
        steps.push({ kind: 'event', event: { type: 'char', keyCode: '\r', modifiers: modifiers(mods, extra) } });
      }
      return steps;
    }
  }
}
