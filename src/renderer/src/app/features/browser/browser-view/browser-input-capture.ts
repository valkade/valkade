/**
 * DOM events on the browser stage → `BrowserInputEvent`s for main. Pure (no Angular), so the
 * mapping is unit-tested. Coordinates are CSS px relative to the stage, i.e. the page viewport.
 */
import type { BrowserInputEvent, BrowserModifier, BrowserMouseButton } from '@shared/browser/browser-input';

type ModifierSource = Pick<MouseEvent, 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>;

export function modifiersOf(e: ModifierSource): BrowserModifier[] {
  const out: BrowserModifier[] = [];
  if (e.shiftKey) out.push('shift');
  if (e.ctrlKey) out.push('control');
  if (e.altKey) out.push('alt');
  if (e.metaKey) out.push('meta');
  return out;
}

/** Mouse back/forward side buttons (`MouseEvent.button` 3/4) → the history action they run, else null. */
export function mouseHistoryAction(button: number): 'back' | 'forward' | null {
  return button === 3 ? 'back' : button === 4 ? 'forward' : null;
}

export function mouseButton(button: number): BrowserMouseButton {
  return button === 1 ? 'middle' : button === 2 ? 'right' : 'left';
}

/** `MouseEvent.buttons` bitmask → held buttons. */
export function heldButtons(buttons: number): BrowserMouseButton[] {
  const out: BrowserMouseButton[] = [];
  if (buttons & 1) out.push('left');
  if (buttons & 2) out.push('right');
  if (buttons & 4) out.push('middle');
  return out;
}

/** Counts repeated clicks (double/triple click) the way the OS would. */
export class ClickCounter {
  private last: { at: number; x: number; y: number; button: number; count: number } | null = null;

  constructor(private readonly intervalMs = 500, private readonly slopPx = 4) {}

  down(button: number, x: number, y: number, at: number): number {
    const prev = this.last;
    const repeat = prev && prev.button === button && at - prev.at <= this.intervalMs &&
      Math.abs(prev.x - x) <= this.slopPx && Math.abs(prev.y - y) <= this.slopPx;
    const count = repeat ? Math.min(3, prev.count + 1) : 1;
    this.last = { at, x, y, button, count };
    return count;
  }

  current(): number {
    return this.last?.count ?? 1;
  }
}

/**
 * Where the page sits on screen: the canvas's client rect plus page CSS px per canvas CSS px
 * (1 when the canvas shows the page at its own size, which is the normal case).
 */
export interface PageMapping {
  left: number;
  top: number;
  scaleX: number;
  scaleY: number;
}

/** Map client coordinates to page coordinates. */
export function toPagePoint(clientX: number, clientY: number, map: PageMapping): { x: number; y: number } {
  return { x: (clientX - map.left) * map.scaleX, y: (clientY - map.top) * map.scaleY };
}

export function pointerToBrowserInput(
  type: 'down' | 'up' | 'move' | 'enter' | 'leave',
  e: Pick<MouseEvent, 'clientX' | 'clientY' | 'button' | 'buttons' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  map: PageMapping,
  clickCount: number,
): BrowserInputEvent {
  const { x, y } = toPagePoint(e.clientX, e.clientY, map);
  return {
    kind: 'mouse',
    type,
    x,
    y,
    button: mouseButton(e.button),
    buttons: heldButtons(e.buttons),
    clickCount: type === 'move' || type === 'enter' || type === 'leave' ? 0 : clickCount,
    modifiers: modifiersOf(e),
  };
}

const LINE_PX = 16;

export function wheelToBrowserInput(
  e: Pick<WheelEvent, 'clientX' | 'clientY' | 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  map: PageMapping,
  pageHeight: number,
): BrowserInputEvent {
  const scale = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? pageHeight : 1;
  const { x, y } = toPagePoint(e.clientX, e.clientY, map);
  return {
    kind: 'wheel',
    x,
    y,
    deltaX: e.deltaX * scale,
    deltaY: e.deltaY * scale,
    modifiers: modifiersOf(e),
  };
}

export function keyToBrowserInput(
  type: 'down' | 'up',
  e: Pick<KeyboardEvent, 'key' | 'code' | 'repeat' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
): BrowserInputEvent | null {
  if (!e.key || e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead' || e.key.length > 32) return null;
  return { kind: 'key', type, key: e.key, code: e.code.slice(0, 32), modifiers: modifiersOf(e), repeat: e.repeat };
}

export type BrowserShortcut = 'reload' | 'reload-hard' | 'back' | 'forward' | 'focus-address' | 'stop';

/** Browser-chrome shortcuts handled by the view instead of the page. */
export function browserShortcutFor(
  e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  platform: 'mac' | 'other',
  loading: boolean,
): BrowserShortcut | null {
  const primary = platform === 'mac' ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  if (e.key === 'F5') return e.shiftKey || e.ctrlKey ? 'reload-hard' : 'reload';
  if (primary && key === 'r') return e.shiftKey ? 'reload-hard' : 'reload';
  if (primary && key === 'l') return 'focus-address';
  if (e.altKey && !primary && e.key === 'ArrowLeft') return 'back';
  if (e.altKey && !primary && e.key === 'ArrowRight') return 'forward';
  if (platform === 'mac' && e.metaKey && e.key === '[') return 'back';
  if (platform === 'mac' && e.metaKey && e.key === ']') return 'forward';
  if (e.key === 'Escape' && loading) return 'stop';
  return null;
}

/**
 * App-menu accelerators (src/main/menu/application-menu.ts, incl. the Electron window-role defaults):
 * the view leaves these un-prevented so the native menu fires them, and never sends them to the page.
 */
export function isAppAccelerator(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  platform: 'mac' | 'other',
): boolean {
  if (platform !== 'mac' && e.key === 'F11' && !e.ctrlKey && !e.altKey && !e.metaKey) return true; // togglefullscreen
  const primary = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primary || e.altKey) return false;
  const key = e.key.toLowerCase();
  if (e.shiftKey) return e.code === 'Backquote' || e.key === '`' || e.key === '~'; // New Terminal
  if (key === 'o' || key === 'n' || e.key === ',' || e.code === 'Comma') return true; // Open Folder, New File, Settings
  if (key === 'm') return true; // minimize
  return platform === 'mac' ? key === 'q' || key === 'h' : key === 'w'; // quit / hide : close
}

const CURSORS: Record<string, string> = {
  default: 'default', pointer: 'default', hand: 'pointer', ibeam: 'text', text: 'text', 'vertical-text': 'vertical-text',
  crosshair: 'crosshair', wait: 'wait', progress: 'progress', help: 'help', move: 'move', cell: 'cell',
  'context-menu': 'context-menu', alias: 'alias', copy: 'copy', 'no-drop': 'no-drop', nodrop: 'no-drop', 'not-allowed': 'not-allowed',
  grab: 'grab', grabbing: 'grabbing', 'zoom-in': 'zoom-in', 'zoom-out': 'zoom-out', none: 'none',
  'e-resize': 'e-resize', 'w-resize': 'w-resize', 'n-resize': 'n-resize', 's-resize': 's-resize',
  'ne-resize': 'ne-resize', 'nw-resize': 'nw-resize', 'se-resize': 'se-resize', 'sw-resize': 'sw-resize',
  'ew-resize': 'ew-resize', 'ns-resize': 'ns-resize', 'nesw-resize': 'nesw-resize', 'nwse-resize': 'nwse-resize',
  'col-resize': 'col-resize', 'row-resize': 'row-resize', 'all-scroll': 'all-scroll',
  'east-panning': 'e-resize', 'west-panning': 'w-resize', 'north-panning': 'n-resize', 'south-panning': 's-resize',
};

/** Electron `cursor-changed` type → CSS cursor (custom cursors fall back to the default arrow). */
export function cssCursor(electronType: string | undefined): string {
  return (electronType && CURSORS[electronType]) || 'default';
}
