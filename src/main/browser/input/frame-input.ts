/**
 * Input for cross-site iframes. An offscreen tab hands every input event to the page's own renderer,
 * which cannot dispatch into an out-of-process iframe: clicks on a Cloudflare/reCAPTCHA/hCaptcha
 * checkbox, a payment field or an embedded player land on the `<iframe>` element in the parent and
 * never reach the frame. This finds the out-of-process iframe under the pointer with CDP and sends
 * the event to that frame's own session in its coordinates; Chromium then reports the same screen
 * position as for the page, so frames agree on where the pointer is.
 *
 * Keys go to whichever frame has focus, but only CDP key events are routed that way (the page's
 * `sendInputEvent` always targets the main frame), so once a click lands in an iframe, keys and text
 * go through the page's CDP session until a click lands back in the page.
 */
import type { BrowserInputEvent, BrowserKeyInput, BrowserModifier, BrowserMouseButton } from '../../../shared/browser/browser-input';
import { translateInput } from './input-translate';

/** The CDP surface needed (`CdpSession`; fakeable in tests). `sessionId` undefined = the page. */
export interface FrameCdp {
  hasFrameSessions(): boolean;
  frameSession(frameId: string): string | undefined;
  isFrameSessionLive(sessionId: string): boolean;
  sendTo<T = unknown>(sessionId: string | undefined, method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

/** An out-of-process iframe and the offset of its viewport in page viewport coordinates. */
export interface FrameRoute {
  sessionId: string;
  offsetX: number;
  offsetY: number;
}

/** Nesting depth searched for out-of-process iframes. */
const MAX_FRAME_DEPTH = 8;
/** Hit-testing and leave notices run on pointer moves; a stalled frame must not hold input for long. */
const ROUTE_TIMEOUT_MS = 1_000;

const MODIFIER_BITS: Record<BrowserModifier, number> = { alt: 1, control: 2, meta: 4, shift: 8 };
const BUTTON_BITS: Record<BrowserMouseButton, number> = { left: 1, right: 2, middle: 4 };

/** Windows virtual-key codes for named keys (CDP needs them for non-text keys to act). */
const NAMED_VK: Readonly<Record<string, number>> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27,
  ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  PrintScreen: 44, Insert: 45, Delete: 46, Meta: 91, ContextMenu: 93, NumLock: 144, ScrollLock: 145,
};

const CODE_VK: Readonly<Record<string, number>> = {
  Space: 32, Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};

export function modifierBits(mods: readonly BrowserModifier[]): number {
  return mods.reduce((bits, mod) => bits | MODIFIER_BITS[mod], 0);
}

export function windowsVirtualKeyCode(key: string, code: string): number {
  const letterOrDigit = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code);
  if (letterOrDigit) return (letterOrDigit[1] ?? letterOrDigit[2])!.charCodeAt(0);
  const numpad = /^Numpad([0-9])$/.exec(code);
  if (numpad) return 96 + Number(numpad[1]);
  const fn = /^F([1-9]|1\d|2[0-4])$/.exec(key);
  if (fn) return 111 + Number(fn[1]);
  if (NAMED_VK[key] !== undefined) return NAMED_VK[key]!;
  if (CODE_VK[code] !== undefined) return CODE_VK[code]!;
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase().charCodeAt(0);
  return 0;
}

/** `Input.dispatchKeyEvent` params for a key the page would type or act on. */
export function cdpKeyEvent(input: BrowserKeyInput, platform: NodeJS.Platform): Record<string, unknown> {
  const mods = input.modifiers;
  const vk = windowsVirtualKeyCode(input.key, input.code);
  const base = {
    modifiers: modifierBits(mods),
    key: input.key,
    code: input.code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    autoRepeat: input.repeat,
    isKeypad: input.code.startsWith('Numpad'),
    ...(input.code.startsWith('Numpad') ? { location: 3 } : {}),
  };
  if (input.type === 'up') return { type: 'keyUp', ...base };
  // Same rule as `translateInput`: shortcuts type nothing, AltGr (Control+Alt on Windows) still does.
  const altGr = platform === 'win32' && mods.includes('control') && mods.includes('alt');
  const shortcut = (mods.includes('control') || mods.includes('meta')) && !altGr;
  const text = shortcut ? '' : input.key === 'Enter' ? '\r' : [...input.key].length === 1 ? input.key : '';
  return text ? { type: 'keyDown', text, unmodifiedText: text, ...base } : { type: 'rawKeyDown', ...base };
}

interface NodeForLocation { backendNodeId?: number }
interface DescribedNode { node?: { frameId?: string } }
interface BoxModel { model?: { content?: number[] } }
interface LayoutMetrics { cssVisualViewport?: { pageX?: number; pageY?: number } }

export class FrameInputRouter {
  /**
   * Where the press landed while a button is held: drags stay there, like pointer capture. 'page'
   * keeps a drag that began on the page (a selection, a scrollbar, a slider) out of the iframes it
   * crosses, so the page also gets the release.
   */
  private capture: FrameRoute | 'page' | null = null;
  /** Frame under the pointer after the last move, told when the pointer leaves it. */
  private hovered: FrameRoute | null = null;
  /** Session of the iframe the last press landed in; keys go through CDP while set. */
  private focusedSession: string | null = null;

  constructor(
    private readonly cdp: FrameCdp,
    private readonly platform: NodeJS.Platform,
  ) {}

  /** Deliver `event` into an out-of-process iframe when it belongs there; false = send it to the page. */
  async dispatch(event: BrowserInputEvent): Promise<boolean> {
    switch (event.kind) {
      case 'mouse':
      case 'wheel':
        return this.dispatchPointer(event);
      case 'key':
        return this.dispatchKey(event);
      case 'text':
        if (!this.keysToFrame() || !event.text) return false;
        await this.cdp.sendTo(undefined, 'Input.insertText', { text: event.text });
        return true;
    }
  }

  private keysToFrame(): boolean {
    if (this.focusedSession && !this.cdp.isFrameSessionLive(this.focusedSession)) this.focusedSession = null;
    return this.focusedSession !== null;
  }

  private async dispatchKey(event: BrowserKeyInput): Promise<boolean> {
    if (!this.keysToFrame()) return false;
    // macOS editing shortcuts become webContents edit commands, which already act on the focused frame.
    if (translateInput(event, this.platform).some((step) => step.kind === 'edit')) return false;
    // The page's session: Chromium sends CDP key events to the focused frame, wherever it is.
    await this.cdp.sendTo(undefined, 'Input.dispatchKeyEvent', cdpKeyEvent(event, this.platform));
    return true;
  }

  private async dispatchPointer(event: Extract<BrowserInputEvent, { kind: 'mouse' | 'wheel' }>): Promise<boolean> {
    if (event.kind === 'mouse' && event.type === 'leave') {
      await this.leaveHovered(null);
      return false;
    }
    // A release outside the tab never arrives; a move with nothing held ends the drag instead.
    if (event.kind === 'mouse' && event.type === 'move' && event.buttons.length === 0) this.capture = null;
    const held = event.kind === 'mouse' && (event.type === 'move' || event.type === 'up') ? this.capture : null;
    if (held === 'page') {
      if (event.kind === 'mouse' && event.type === 'up') this.capture = null;
      await this.leaveHovered(null);
      return false;
    }
    const route = held ?? (this.cdp.hasFrameSessions() ? await this.routeAt(event.x, event.y) : null);
    await this.leaveHovered(route);
    if (event.kind === 'mouse' && event.type === 'down') this.focusedSession = route?.sessionId ?? null;
    if (!route) {
      if (event.kind === 'mouse' && event.type === 'down') this.capture = 'page';
      else if (event.kind === 'mouse' && event.type === 'up') this.capture = null;
      return false;
    }
    const x = event.x - route.offsetX;
    const y = event.y - route.offsetY;
    const modifiers = modifierBits(event.modifiers);
    try {
      if (event.kind === 'wheel') {
        // CDP wheel deltas use the DOM convention (positive scrolls down/right).
        await this.cdp.sendTo(route.sessionId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel', x, y, deltaX: event.deltaX || 0, deltaY: event.deltaY || 0, modifiers, pointerType: 'mouse',
        });
      } else {
        const type = event.type === 'down' ? 'mousePressed' : event.type === 'up' ? 'mouseReleased' : 'mouseMoved';
        const button = event.type === 'down' || event.type === 'up' ? event.button : (event.buttons[0] ?? 'none');
        const buttons = event.buttons.reduce((bits, b) => bits | BUTTON_BITS[b], 0);
        await this.cdp.sendTo(route.sessionId, 'Input.dispatchMouseEvent', {
          type, x, y, button, buttons, clickCount: Math.max(0, Math.min(3, event.clickCount)), modifiers, pointerType: 'mouse',
        });
      }
    } catch {
      // The frame went away mid-event: forget it and let the page have the event.
      if (event.kind === 'mouse' && event.type === 'down') this.capture = 'page';
      else if (this.capture !== 'page' && this.capture?.sessionId === route.sessionId) this.capture = null;
      if (this.hovered?.sessionId === route.sessionId) this.hovered = null;
      if (this.focusedSession === route.sessionId) this.focusedSession = null;
      return false;
    }
    if (event.kind === 'mouse') {
      if (event.type === 'down') this.capture = route;
      else if (event.type === 'up') this.capture = null;
    }
    this.hovered = route;
    return true;
  }

  /** Move the pointer out of the previously hovered frame when it is no longer under it. */
  private async leaveHovered(next: FrameRoute | null): Promise<void> {
    const prev = this.hovered;
    if (!prev || prev.sessionId === next?.sessionId) return;
    this.hovered = null;
    if (!this.cdp.isFrameSessionLive(prev.sessionId)) return;
    await this.cdp
      .sendTo(prev.sessionId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0, pointerType: 'mouse' }, ROUTE_TIMEOUT_MS)
      .catch(() => undefined);
  }

  /**
   * The innermost out-of-process iframe at page viewport point (x, y), or null when the page itself
   * is there. Each level hit-tests its own document (so overlays above an iframe keep their clicks)
   * and descends when the hit element owns an attached iframe.
   */
  async routeAt(x: number, y: number): Promise<FrameRoute | null> {
    let route: FrameRoute | null = null;
    let sessionId: string | undefined;
    let localX = x;
    let localY = y;
    try {
      for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
        // getNodeForLocation takes document coordinates: add the frame's scroll offset.
        const metrics = await this.cdp.sendTo<LayoutMetrics>(sessionId, 'Page.getLayoutMetrics', undefined, ROUTE_TIMEOUT_MS).catch(() => null);
        const scrollX = finite(metrics?.cssVisualViewport?.pageX);
        const scrollY = finite(metrics?.cssVisualViewport?.pageY);
        const hit = await this.cdp.sendTo<NodeForLocation>(sessionId, 'DOM.getNodeForLocation', {
          x: Math.round(localX + scrollX),
          y: Math.round(localY + scrollY),
          includeUserAgentShadowDOM: true,
        }, ROUTE_TIMEOUT_MS);
        if (typeof hit?.backendNodeId !== 'number') break;
        const described = await this.cdp.sendTo<DescribedNode>(sessionId, 'DOM.describeNode', { backendNodeId: hit.backendNodeId }, ROUTE_TIMEOUT_MS);
        const frameId = described?.node?.frameId;
        const child = frameId ? this.cdp.frameSession(frameId) : undefined;
        if (!child) break;
        const box = await this.cdp.sendTo<BoxModel>(sessionId, 'DOM.getBoxModel', { backendNodeId: hit.backendNodeId }, ROUTE_TIMEOUT_MS);
        const content = box?.model?.content;
        if (!Array.isArray(content) || content.length < 8) break;
        localX -= content[0]!;
        localY -= content[1]!;
        sessionId = child;
        route = { sessionId: child, offsetX: x - localX, offsetY: y - localY };
      }
    } catch {
      // A frame navigated or detached mid-walk: deliver to the deepest frame found so far.
    }
    return route;
  }
}

function finite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
