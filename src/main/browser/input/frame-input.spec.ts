import { describe, expect, it } from 'vitest';
import type { BrowserInputEvent, BrowserKeyInput } from '../../../shared/browser/browser-input';
import { cdpKeyEvent, FrameInputRouter, windowsVirtualKeyCode, type FrameCdp } from './frame-input';

/** A rectangle in a document (document coordinates), optionally owning an out-of-process frame. */
interface Region { id: number; x: number; y: number; w: number; h: number; frameId?: string }
interface Doc { scrollX: number; scrollY: number; regions: Region[] }

/**
 * Page scrolled 1000px down with a cross-site iframe (frame F1, content box at viewport 55,205),
 * which holds a button and a nested cross-site iframe (frame F2 at 100,100 inside F1).
 */
function fakePage(opts: { attachF2?: boolean } = {}) {
  const docs: Record<string, Doc> = {
    page: { scrollX: 0, scrollY: 1000, regions: [{ id: 1, x: 55, y: 1205, w: 600, h: 400, frameId: 'F1' }, { id: 2, x: 0, y: 0, w: 800, h: 4000 }] },
    S1: { scrollX: 0, scrollY: 0, regions: [{ id: 11, x: 100, y: 100, w: 300, h: 200, frameId: 'F2' }, { id: 12, x: 10, y: 10, w: 80, h: 30 }, { id: 13, x: 0, y: 0, w: 600, h: 400 }] },
    S2: { scrollX: 0, scrollY: 0, regions: [{ id: 21, x: 0, y: 0, w: 300, h: 200 }] },
  };
  const sessions = new Map<string, string>([['F1', 'S1'], ...(opts.attachF2 === false ? [] : [['F2', 'S2'] as [string, string]])]);
  const live = new Set(sessions.values());
  const input: Array<{ session: string; method: string; params: Record<string, unknown> }> = [];
  const regionOf = (doc: Doc, id: number) => doc.regions.find((r) => r.id === id)!;
  const cdp: FrameCdp = {
    hasFrameSessions: () => sessions.size > 0,
    frameSession: (frameId) => sessions.get(frameId),
    isFrameSessionLive: (sessionId) => live.has(sessionId),
    sendTo: async <T,>(sessionId: string | undefined, method: string, params?: unknown): Promise<T> => {
      const key = sessionId ?? 'page';
      if (sessionId && !live.has(sessionId)) throw new Error('No session with given id');
      const doc = docs[key]!;
      const p = (params ?? {}) as Record<string, number>;
      switch (method) {
        case 'Page.getLayoutMetrics':
          return { cssVisualViewport: { pageX: doc.scrollX, pageY: doc.scrollY } } as T;
        case 'DOM.getNodeForLocation': {
          const hit = doc.regions.find((r) => p.x! >= r.x && p.x! < r.x + r.w && p.y! >= r.y && p.y! < r.y + r.h);
          return { backendNodeId: hit?.id } as T;
        }
        case 'DOM.describeNode':
          return { node: { frameId: regionOf(doc, p.backendNodeId!).frameId } } as T;
        case 'DOM.getBoxModel': {
          const r = regionOf(doc, p.backendNodeId!);
          const x = r.x - doc.scrollX;
          const y = r.y - doc.scrollY;
          return { model: { content: [x, y, x + r.w, y, x + r.w, y + r.h, x, y + r.h] } } as T;
        }
        default:
          input.push({ session: key, method, params: params as Record<string, unknown> });
          return {} as T;
      }
    },
  };
  const detach = (sessionId: string) => live.delete(sessionId);
  return { cdp, input, detach };
}

const mouse = (type: 'down' | 'up' | 'move', x: number, y: number, buttons: Array<'left'> = []): BrowserInputEvent =>
  ({ kind: 'mouse', type, x, y, button: 'left', buttons, clickCount: type === 'move' ? 0 : 1, modifiers: [] });
const key = (k: string, code: string, mods: BrowserKeyInput['modifiers'] = [], type: 'down' | 'up' = 'down'): BrowserKeyInput =>
  ({ kind: 'key', type, key: k, code, modifiers: mods, repeat: false });

describe('FrameInputRouter', () => {
  it('leaves input to the page when the page has no cross-site iframes', async () => {
    const page = fakePage();
    const router = new FrameInputRouter({ ...page.cdp, hasFrameSessions: () => false }, 'win32');
    expect(await router.dispatch(mouse('down', 105, 230, ['left']))).toBe(false);
    expect(page.input).toEqual([]);
  });

  it('clicks inside a cross-site iframe in its own coordinates, through scroll and offsets', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    expect(await router.dispatch(mouse('down', 105, 230, ['left']))).toBe(true);
    expect(await router.dispatch(mouse('up', 105, 230))).toBe(true);
    expect(page.input.map((c) => [c.session, c.params.type, c.params.x, c.params.y, c.params.buttons])).toEqual([
      ['S1', 'mousePressed', 50, 25, 1],
      ['S1', 'mouseReleased', 50, 25, 0],
    ]);
  });

  it('reaches iframes nested inside cross-site iframes', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('down', 55 + 100 + 70, 205 + 100 + 50, ['left']));
    expect(page.input[0]).toMatchObject({ session: 'S2', params: { type: 'mousePressed', x: 70, y: 50 } });
  });

  it('stops at the deepest attached frame when a nested one is not attached yet', async () => {
    const page = fakePage({ attachF2: false });
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('down', 55 + 100 + 70, 205 + 100 + 50, ['left']));
    expect(page.input[0]).toMatchObject({ session: 'S1', params: { x: 170, y: 150 } });
  });

  it('leaves clicks outside iframes to the page', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    expect(await router.dispatch(mouse('down', 700, 100, ['left']))).toBe(false);
    expect(page.input).toEqual([]);
  });

  it('keeps a drag in the frame it started in, even outside it (slider challenges)', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('down', 105, 230, ['left']));
    expect(await router.dispatch(mouse('move', 760, 100, ['left']))).toBe(true);
    expect(await router.dispatch(mouse('up', 760, 100))).toBe(true);
    expect(page.input.map((c) => [c.session, c.params.type, c.params.x, c.params.y])).toEqual([
      ['S1', 'mousePressed', 50, 25],
      ['S1', 'mouseMoved', 705, -105],
      ['S1', 'mouseReleased', 705, -105],
    ]);
    // Released: the page gets the pointer back.
    expect(await router.dispatch(mouse('move', 760, 100))).toBe(false);
  });

  it('keeps a drag that began on the page with the page while it crosses an iframe', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('move', 105, 230));
    expect(await router.dispatch(mouse('down', 700, 100, ['left']))).toBe(false);
    expect(await router.dispatch(mouse('move', 105, 230, ['left']))).toBe(false);
    // The page gets the release too, or it would stay stuck in the drag.
    expect(await router.dispatch(mouse('up', 105, 230))).toBe(false);
    expect(page.input.map((c) => [c.session, c.params.type, c.params.x, c.params.y])).toEqual([
      ['S1', 'mouseMoved', 50, 25],
      ['S1', 'mouseMoved', -1, -1],
    ]);
    // Released: the iframe under the pointer gets it again.
    expect(await router.dispatch(mouse('move', 105, 230))).toBe(true);
  });

  it('lets the page keep a press whose iframe went away, release included', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    const send = page.cdp.sendTo;
    let failInput = true;
    page.cdp.sendTo = (async (sessionId: string | undefined, method: string, params?: unknown) => {
      if (failInput && method === 'Input.dispatchMouseEvent') throw new Error('frame gone');
      return send(sessionId, method, params);
    }) as typeof send;
    expect(await router.dispatch(mouse('down', 105, 230, ['left']))).toBe(false);
    failInput = false;
    expect(await router.dispatch(mouse('up', 105, 230))).toBe(false);
    expect(page.input).toEqual([]);
  });

  it('ends a drag whose release happened outside the tab', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('down', 105, 230, ['left']));
    expect(await router.dispatch(mouse('move', 760, 100))).toBe(false);
  });

  it('moves the pointer out of a frame it leaves, so hover ends there', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('move', 105, 230));
    await router.dispatch(mouse('move', 700, 100));
    expect(page.input.map((c) => [c.session, c.params.type, c.params.x, c.params.y])).toEqual([
      ['S1', 'mouseMoved', 50, 25],
      ['S1', 'mouseMoved', -1, -1],
    ]);
  });

  it('does not wait long on a stalled frame to tell it the pointer left', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    const send = page.cdp.sendTo;
    const timeouts: Array<number | undefined> = [];
    page.cdp.sendTo = (async (sessionId: string | undefined, method: string, params?: unknown, timeoutMs?: number) => {
      if ((params as { x?: number } | undefined)?.x === -1) timeouts.push(timeoutMs);
      return send(sessionId, method, params);
    }) as typeof send;
    await router.dispatch(mouse('move', 105, 230));
    await router.dispatch(mouse('move', 700, 100));
    expect(timeouts).toEqual([1000]);
  });

  it('sends wheel events into the frame in DOM delta convention', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    expect(await router.dispatch({ kind: 'wheel', x: 105, y: 230, deltaX: 0, deltaY: 120, modifiers: ['shift'] })).toBe(true);
    expect(page.input[0]).toMatchObject({ session: 'S1', params: { type: 'mouseWheel', x: 50, y: 25, deltaY: 120, modifiers: 8 } });
  });

  it('types into the frame clicked last, through the page session, until a click lands on the page', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    expect(await router.dispatch(key('a', 'KeyA'))).toBe(false);
    await router.dispatch(mouse('down', 105, 230, ['left']));
    await router.dispatch(mouse('up', 105, 230));
    expect(await router.dispatch(key('a', 'KeyA'))).toBe(true);
    expect(await router.dispatch({ kind: 'text', text: 'é' })).toBe(true);
    expect(page.input.slice(2).map((c) => [c.session, c.method, c.params.type ?? c.params.text])).toEqual([
      ['page', 'Input.dispatchKeyEvent', 'keyDown'],
      ['page', 'Input.insertText', 'é'],
    ]);
    await router.dispatch(mouse('down', 700, 100, ['left']));
    expect(await router.dispatch(key('b', 'KeyB'))).toBe(false);
  });

  it('stops routing keys once the focused frame is gone', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('down', 105, 230, ['left']));
    page.detach('S1');
    expect(await router.dispatch(key('a', 'KeyA'))).toBe(false);
  });

  it('leaves macOS editing shortcuts to webContents edit commands', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'darwin');
    await router.dispatch(mouse('down', 105, 230, ['left']));
    expect(await router.dispatch(key('c', 'KeyC', ['meta']))).toBe(false);
  });

  it('gives up on a frame that detaches mid-click and lets the page have the event', async () => {
    const page = fakePage();
    const router = new FrameInputRouter(page.cdp, 'win32');
    await router.dispatch(mouse('move', 105, 230));
    page.detach('S1');
    expect(await router.dispatch(mouse('down', 105, 230, ['left']))).toBe(false);
  });
});

describe('cdpKeyEvent', () => {
  it('types printable keys and Enter, and sends raw key downs for shortcuts and named keys', () => {
    expect(cdpKeyEvent(key('a', 'KeyA'), 'win32')).toMatchObject({ type: 'keyDown', text: 'a', windowsVirtualKeyCode: 65 });
    expect(cdpKeyEvent(key('Enter', 'Enter'), 'win32')).toMatchObject({ type: 'keyDown', text: '\r', windowsVirtualKeyCode: 13 });
    expect(cdpKeyEvent(key('a', 'KeyA', ['control']), 'win32')).toMatchObject({ type: 'rawKeyDown', modifiers: 2, windowsVirtualKeyCode: 65 });
    expect(cdpKeyEvent(key('Backspace', 'Backspace'), 'win32')).toMatchObject({ type: 'rawKeyDown', windowsVirtualKeyCode: 8 });
    expect(cdpKeyEvent(key('a', 'KeyA', [], 'up'), 'win32')).toMatchObject({ type: 'keyUp', key: 'a' });
  });

  it('keeps AltGr characters on Windows', () => {
    expect(cdpKeyEvent(key('@', 'KeyQ', ['control', 'alt']), 'win32')).toMatchObject({ type: 'keyDown', text: '@' });
    expect(cdpKeyEvent(key('@', 'KeyQ', ['control', 'alt']), 'linux')).toMatchObject({ type: 'rawKeyDown' });
  });

  it('maps virtual key codes from code first, then key', () => {
    expect(windowsVirtualKeyCode('1', 'Digit1')).toBe(49);
    expect(windowsVirtualKeyCode('1', 'Numpad1')).toBe(97);
    expect(windowsVirtualKeyCode('F5', 'F5')).toBe(116);
    expect(windowsVirtualKeyCode(',', 'Comma')).toBe(188);
    expect(windowsVirtualKeyCode('z', '')).toBe(90);
  });
});
