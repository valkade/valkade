import { describe, expect, it, vi } from 'vitest';
import type { BrowserInputEvent } from '../../../shared/browser/browser-input';
import { ControlArbiter } from './control-arbiter';
import { InputRouter, type InputTarget } from './input-router';
import { blockedAgentKeyReason, electronKeyCode, normalizeAgentKey, normalizeAgentModifiers, translateInput } from './input-translate';

const key = (k: string, mods: string[] = [], type: 'down' | 'up' = 'down', code = ''): BrowserInputEvent =>
  ({ kind: 'key', type, key: k, code, modifiers: mods as never, repeat: false });

describe('translateInput', () => {
  it('maps printable keys to keyDown + char', () => {
    expect(translateInput(key('a'), 'win32')).toEqual([
      { kind: 'event', event: { type: 'keyDown', keyCode: 'a', modifiers: [] } },
      { kind: 'event', event: { type: 'char', keyCode: 'a', modifiers: [] } },
    ]);
    expect(translateInput(key('a', [], 'up'), 'win32')).toEqual([{ kind: 'event', event: { type: 'keyUp', keyCode: 'a', modifiers: [] } }]);
  });

  it('sends no char for shortcuts but keeps AltGr characters on Windows', () => {
    expect(translateInput(key('a', ['control']), 'win32')).toHaveLength(1);
    expect(translateInput(key('@', ['control', 'alt']), 'win32')).toHaveLength(2);
    expect(translateInput(key('@', ['control', 'alt']), 'linux')).toHaveLength(1);
  });

  it('maps named keys and Enter submits', () => {
    expect(electronKeyCode('ArrowLeft', 'ArrowLeft')).toBe('Left');
    expect(electronKeyCode(' ', 'Space')).toBe('Space');
    expect(electronKeyCode('+', 'Equal')).toBe('Plus');
    expect(electronKeyCode('5', 'Numpad5')).toBe('num5');
    expect(electronKeyCode('F13', 'F13')).toBe('F13');
    expect(electronKeyCode('Unidentified', '')).toBeNull();
    const enter = translateInput(key('Enter'), 'win32');
    expect(enter[1]).toEqual({ kind: 'event', event: { type: 'char', keyCode: '\r', modifiers: [] } });
  });

  it('turns macOS Cmd edit shortcuts into editing commands', () => {
    expect(translateInput(key('c', ['meta']), 'darwin')).toEqual([{ kind: 'edit', command: 'copy' }]);
    expect(translateInput(key('z', ['meta', 'shift']), 'darwin')).toEqual([{ kind: 'edit', command: 'redo' }]);
  });

  it('flips wheel deltas into Chromium convention, keeps held buttons on drags, and omits button on hover', () => {
    const [wheel] = translateInput({ kind: 'wheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: [] }, 'win32');
    expect(wheel).toMatchObject({ event: { type: 'mouseWheel', deltaY: -120, wheelTicksY: -1, canScroll: true } });
    const [move] = translateInput({ kind: 'mouse', type: 'move', x: 1.4, y: 2.6, button: 'left', buttons: ['left'], clickCount: 0, modifiers: ['shift'] }, 'win32');
    expect(move).toEqual({ kind: 'event', event: { type: 'mouseMove', x: 1, y: 3, clickCount: 0, modifiers: ['shift', 'leftbuttondown'] } });
    const [down] = translateInput({ kind: 'mouse', type: 'down', x: 4, y: 5, button: 'right', buttons: ['right'], clickCount: 1, modifiers: [] }, 'win32');
    expect(down).toEqual({ kind: 'event', event: { type: 'mouseDown', x: 4, y: 5, button: 'right', clickCount: 1, modifiers: ['rightbuttondown'] } });
  });

  it('inserts committed text as-is', () => {
    expect(translateInput({ kind: 'text', text: '😀' }, 'win32')).toEqual([{ kind: 'insert', text: '😀' }]);
  });

  it('normalizes agent keys/modifiers and blocks clipboard & window shortcuts', () => {
    expect(normalizeAgentKey('esc')).toBe('Escape');
    expect(normalizeAgentKey('Space')).toBe(' ');
    expect(normalizeAgentKey('down')).toBe('ArrowDown');
    expect(normalizeAgentKey('f5')).toBe('F5');
    expect(normalizeAgentKey('k')).toBe('k');
    expect(normalizeAgentKey('NotARealKey')).toBeNull();
    expect(normalizeAgentModifiers(['ctrl', 'Shift', 'control'])).toEqual(['control', 'shift']);
    expect(normalizeAgentModifiers(['cmd', 'option'])).toEqual(['meta', 'alt']);
    expect(normalizeAgentModifiers(['bogus'])).toBeNull();
    expect(blockedAgentKeyReason('v', ['control'])).toMatch(/Clipboard/);
    expect(blockedAgentKeyReason('c', ['meta'])).toMatch(/Clipboard/);
    expect(blockedAgentKeyReason('Insert', ['shift'])).toMatch(/Clipboard/);
    expect(blockedAgentKeyReason('F12', [])).toMatch(/DevTools/);
    expect(blockedAgentKeyReason('w', ['control'])).toMatch(/Window/);
    expect(blockedAgentKeyReason('Escape', [])).toBeNull();
    expect(blockedAgentKeyReason('k', ['control'])).toBeNull();
    expect(blockedAgentKeyReason('Tab', ['shift'])).toBeNull();
  });
});

describe('ControlArbiter', () => {
  it('grants one session a lease and lets the user take over', () => {
    const arbiter = new ControlArbiter();
    const revoked = vi.fn();
    arbiter.onRevoke(revoked);
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    expect(arbiter.acquire('t1', { id: 's1', label: 'Agent' })).toBe(lease);
    expect(() => arbiter.acquire('t1', { id: 's2', label: 'Other' })).toThrow(expect.objectContaining({ code: 'NO_CONTROL' }));
    expect(arbiter.state('t1')).toMatchObject({ mode: 'agent', agentLabel: 'Agent', userHold: false });
    expect(arbiter.takeOver('t1', 'user-input')).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(revoked).toHaveBeenCalledWith(lease, 'user-input');
    expect(arbiter.state('t1')).toMatchObject({ mode: 'user', userHold: true });
    expect(() => arbiter.acquire('t1', { id: 's1', label: 'Agent' })).toThrow(expect.objectContaining({ code: 'USER_HAS_CONTROL' }));
    expect(() => arbiter.assertLease('t1', lease.id)).toThrow(expect.objectContaining({ code: 'USER_TOOK_OVER' }));
    arbiter.releaseToAgent('t1');
    expect(arbiter.acquire('t1', { id: 's1', label: 'Agent' }).id).not.toBe(lease.id);
  });

  it('ends leases with their session', () => {
    const arbiter = new ControlArbiter();
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    arbiter.endSession('s1');
    expect(lease.signal.aborted).toBe(true);
    expect(arbiter.state('t1')).toMatchObject({ mode: 'user', userHold: false });
  });
});

function fakeTarget(): InputTarget & { events: unknown[] } {
  const events: unknown[] = [];
  return {
    events,
    isDestroyed: () => false,
    sendInputEvent: (e) => { events.push(e); },
    copy: vi.fn(), cut: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), undo: vi.fn(), redo: vi.fn(),
    insertText: vi.fn(async (text: string) => { events.push({ insert: text }); }),
  };
}

describe('InputRouter', () => {
  const down: BrowserInputEvent = { kind: 'mouse', type: 'down', x: 1, y: 1, button: 'left', buttons: ['left'], clickCount: 1, modifiers: [] };
  const move: BrowserInputEvent = { kind: 'mouse', type: 'move', x: 1, y: 1, button: 'left', buttons: [], clickCount: 0, modifiers: [] };

  it('passes user input through when nobody else drives', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = fakeTarget();
    await router.dispatchUser('t1', target, down);
    expect(target.events).toHaveLength(1);
  });

  it('swallows user input that takes over from the agent, and drops hover', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = fakeTarget();
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    await router.dispatchUser('t1', target, move);
    expect(arbiter.state('t1').mode).toBe('agent');
    await router.dispatchUser('t1', target, down);
    expect(target.events).toHaveLength(0);
    expect(lease.signal.aborted).toBe(true);
    await expect(router.dispatchAgent('t1', target, lease, down)).rejects.toMatchObject({ code: 'USER_TOOK_OVER' });
  });

  it('stops agent typing the moment the user takes over', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = fakeTarget();
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    let sent = 0;
    target.sendInputEvent = () => {
      if (++sent === 4) arbiter.takeOver('t1', 'user-input');
    };
    await expect(router.typeText('t1', target, lease, 'abcdef')).rejects.toMatchObject({ code: 'USER_TOOK_OVER' });
    expect(sent).toBeLessThan(18);
  });

  it('records inputs with typed characters masked', async () => {
    const arbiter = new ControlArbiter();
    const record = vi.fn();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => ({ active: true, record, sampleFrame: vi.fn(), close: vi.fn() }), includeTypedText: () => false });
    await router.dispatchUser('t1', fakeTarget(), key('x'));
    expect(record).toHaveBeenCalledWith({ kind: 'input', actor: 'user', input: { kind: 'key', type: 'down', key: '•' } });
  });
});
