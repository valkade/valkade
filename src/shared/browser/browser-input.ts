/** Input events the renderer forwards to a browser tab (CSS px, relative to the page viewport). */
export type BrowserModifier = 'shift' | 'control' | 'alt' | 'meta';

export const BROWSER_MODIFIERS: readonly BrowserModifier[] = ['shift', 'control', 'alt', 'meta'];

export type BrowserMouseButton = 'left' | 'middle' | 'right';

export interface BrowserMouseInput {
  kind: 'mouse';
  type: 'down' | 'up' | 'move' | 'enter' | 'leave';
  x: number;
  y: number;
  button: BrowserMouseButton;
  /** Buttons held during a move (drag), so the page sees `buttons`. */
  buttons: BrowserMouseButton[];
  clickCount: number;
  modifiers: BrowserModifier[];
}

export interface BrowserWheelInput {
  kind: 'wheel';
  x: number;
  y: number;
  /** DOM `WheelEvent` deltas in CSS px (deltaMode already normalized). */
  deltaX: number;
  deltaY: number;
  modifiers: BrowserModifier[];
}

export interface BrowserKeyInput {
  kind: 'key';
  type: 'down' | 'up';
  /** DOM `KeyboardEvent.key`. */
  key: string;
  /** DOM `KeyboardEvent.code`. */
  code: string;
  modifiers: BrowserModifier[];
  repeat: boolean;
}

/** Committed text (IME composition end, paste-like input) inserted without key events. */
export interface BrowserTextInput {
  kind: 'text';
  text: string;
}

export type BrowserInputEvent = BrowserMouseInput | BrowserWheelInput | BrowserKeyInput | BrowserTextInput;

export const BROWSER_TEXT_INPUT_MAX = 4000;
