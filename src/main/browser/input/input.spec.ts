import { describe, expect, it, vi } from 'vitest';
import type { BrowserInputEvent } from '../../../shared/browser/browser-input';
import {
  DEFAULT_AGENT_POINTER_MOTION,
  initialPointerOrigin,
  planPointerPath,
  randomDelay,
} from './agent-pointer-motion';
import { ControlArbiter } from './control-arbiter';
import { InputRouter, type AgentPointerState, type InputTarget } from './input-router';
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

  it('gives every mouse and wheel event a screen position (Chromium reports 0,0 without one)', () => {
    for (const input of [
      { kind: 'mouse', type: 'down', x: 120.4, y: 80.6, button: 'left', buttons: ['left'], clickCount: 1, modifiers: [] },
      { kind: 'mouse', type: 'move', x: 120.4, y: 80.6, button: 'left', buttons: [], clickCount: 0, modifiers: [] },
      { kind: 'wheel', x: 120.4, y: 80.6, deltaX: 0, deltaY: 120, modifiers: [] },
    ] as const) {
      const [step] = translateInput(input, 'win32');
      expect(step).toMatchObject({ kind: 'event', event: { x: 120, y: 81, globalX: 120, globalY: 81 } });
    }
  });

  it('flips wheel deltas into Chromium convention, keeps held buttons on drags, and omits button on hover', () => {
    const [wheel] = translateInput({ kind: 'wheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: [] }, 'win32');
    expect(wheel).toMatchObject({ event: { type: 'mouseWheel', deltaY: -120, wheelTicksY: -1, canScroll: true } });
    const [move] = translateInput({ kind: 'mouse', type: 'move', x: 1.4, y: 2.6, button: 'left', buttons: ['left'], clickCount: 0, modifiers: ['shift'] }, 'win32');
    expect(move).toEqual({ kind: 'event', event: { type: 'mouseMove', x: 1, y: 3, globalX: 1, globalY: 3, clickCount: 0, modifiers: ['shift', 'leftbuttondown'] } });
    const [down] = translateInput({ kind: 'mouse', type: 'down', x: 4, y: 5, button: 'right', buttons: ['right'], clickCount: 1, modifiers: [] }, 'win32');
    expect(down).toEqual({ kind: 'event', event: { type: 'mouseDown', x: 4, y: 5, globalX: 4, globalY: 5, button: 'right', clickCount: 1, modifiers: ['rightbuttondown'] } });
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

  it('sends nothing to the page for events a cross-site iframe took', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = { ...fakeTarget(), dispatchToFrame: vi.fn(async (e: BrowserInputEvent) => e.kind === 'mouse' && e.type === 'down') };
    await router.dispatchUser('t1', target, down);
    await router.dispatchUser('t1', target, move);
    expect(target.dispatchToFrame).toHaveBeenCalledTimes(2);
    expect(target.events).toEqual([expect.objectContaining({ type: 'mouseMove' })]);
  });

  it('falls back to the page when iframe delivery fails', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = { ...fakeTarget(), dispatchToFrame: vi.fn(async () => { throw new Error('frame gone'); }) };
    await router.dispatchUser('t1', target, down);
    expect(target.events).toEqual([expect.objectContaining({ type: 'mouseDown' })]);
  });

  it('keeps arrival order when iframe routing is slow and callers do not await', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const order: string[] = [];
    const base = fakeTarget();
    const target: InputTarget = {
      ...base,
      sendInputEvent: (e) => { order.push(`page:${e.type}`); },
      // The first event takes longest to route; it must still be delivered first.
      dispatchToFrame: async (e) => {
        await new Promise((resolve) => setTimeout(resolve, e.kind === 'mouse' && e.type === 'down' ? 20 : 0));
        return false;
      },
    };
    const up: BrowserInputEvent = { ...down, type: 'up', buttons: [] };
    void router.dispatchUser('t1', target, down);
    void router.dispatchUser('t1', target, move);
    await router.dispatchUser('t1', target, up);
    expect(order).toEqual(['page:mouseDown', 'page:mouseMove', 'page:mouseUp']);
  });

  it('delivers only the newest of the pointer moves that pile up behind slow iframe routing', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const target = { ...fakeTarget(), dispatchToFrame: async () => { await gate; return false; } };
    const drag = (x: number): BrowserInputEvent => ({ ...move, x, y: x, buttons: ['left'] });
    void router.dispatchUser('t1', target, down);
    void router.dispatchUser('t1', target, drag(5));
    void router.dispatchUser('t1', target, drag(7));
    const newest = router.dispatchUser('t1', target, drag(9));
    // A move with other buttons is a different gesture, and the release must never be skipped.
    void router.dispatchUser('t1', target, { ...move, x: 11, y: 11 });
    const up = router.dispatchUser('t1', target, { ...down, type: 'up', buttons: [] });
    release();
    await Promise.all([newest, up]);
    expect(target.events.map((e) => [(e as { type: string }).type, (e as { x: number }).x])).toEqual([
      ['mouseDown', 1], ['mouseMove', 9], ['mouseMove', 11], ['mouseUp', 1],
    ]);
  });

  it('drops an agent event whose lease ended while it waited its turn or was being routed', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dispatchToFrame = vi.fn(async () => { await gate; return false; });
    const target = { ...fakeTarget(), dispatchToFrame };
    const first = router.dispatchUser('t1', target, move);
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    const queued = expect(router.dispatchAgent('t1', target, lease, down)).rejects.toMatchObject({ code: 'USER_TOOK_OVER' });
    arbiter.takeOver('t1', 'user-button');
    release();
    await first;
    await queued;
    // Never routed, never sent: only the user's own move reached the page.
    expect(dispatchToFrame).toHaveBeenCalledTimes(1);
    expect(target.events).toEqual([expect.objectContaining({ type: 'mouseMove' })]);

    arbiter.releaseToAgent('t1');
    const again = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    dispatchToFrame.mockImplementationOnce(async () => { arbiter.takeOver('t1', 'user-button'); return false; });
    await expect(router.dispatchAgent('t1', target, again, down)).rejects.toMatchObject({ code: 'USER_TOOK_OVER' });
    expect(target.events).toHaveLength(1);
  });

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

  it('fails agent input on a torn-down page instead of reporting success', async () => {
    const arbiter = new ControlArbiter();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
    const target = { ...fakeTarget(), isDestroyed: () => true };
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    await expect(router.dispatchAgent('t1', target, lease, down)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(router.typeText('t1', target, lease, 'abc')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(target.events).toHaveLength(0);
  });

  it('records inputs with typed characters masked', async () => {
    const arbiter = new ControlArbiter();
    const record = vi.fn();
    const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => ({ active: true, record, sampleFrame: vi.fn(), close: vi.fn() }), includeTypedText: () => false });
    await router.dispatchUser('t1', fakeTarget(), key('x'));
    expect(record).toHaveBeenCalledWith({ kind: 'input', actor: 'user', input: { kind: 'key', type: 'down', key: '•' } });
  });

  it('tracks rounded agent pointer coordinates, pressed state, clickSeq, revoke reset, and forgetTab', async () => {
    const arbiter = new ControlArbiter();
    const emitted: AgentPointerState[] = [];
    const router = new InputRouter({
      arbiter,
      platform: 'win32',
      recorder: () => null,
      includeTypedText: () => false,
      onAgentPointer: (_tabId, pointer) => emitted.push(pointer),
    });
    const target = fakeTarget();
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });

    await router.dispatchAgent('t1', target, lease, { kind: 'mouse', type: 'move', x: 10.4, y: 20.6, button: 'left', buttons: [], clickCount: 0, modifiers: [] });
    await router.dispatchAgent('t1', target, lease, { kind: 'mouse', type: 'down', x: 10.4, y: 20.6, button: 'left', buttons: ['left'], clickCount: 1, modifiers: [] });
    expect(router.agentPointer('t1')).toEqual({ x: 10, y: 21, pressed: true, clickSeq: 1 });

    // Revoking the lease clears the pressed flag so the cursor cannot stay stuck depressed.
    arbiter.takeOver('t1', 'user-button');
    expect(router.agentPointer('t1')).toEqual({ x: 10, y: 21, pressed: false, clickSeq: 1 });
    expect(emitted).toEqual([
      { x: 10, y: 21, pressed: false, clickSeq: 0 },
      { x: 10, y: 21, pressed: true, clickSeq: 1 },
      { x: 10, y: 21, pressed: false, clickSeq: 1 },
    ]);

    router.forgetTab('t1');
    expect(router.agentPointer('t1')).toBeNull();
  });
});

describe('agent pointer motion', () => {
  it('picks random delays strictly within inclusive bounds', () => {
    expect(randomDelay([25, 75], () => 0)).toBe(25);
    expect(randomDelay([25, 75], () => 0.999999)).toBe(75);
    expect(randomDelay([45, 110], () => 0.5)).toBe(78);
    expect(randomDelay([30, 30], () => 0.2)).toBe(30);
  });

  it('plans curved pixel-exact trajectories clamped inside the viewport with randomized step delays', () => {
    let seed = 17;
    const rng = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    const viewport = { width: 800, height: 600 };
    const steps = planPointerPath({ x: 40, y: 50 }, { x: 640, y: 420 }, viewport, DEFAULT_AGENT_POINTER_MOTION, rng);

    expect(steps.length).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.minSteps);
    expect(steps.length).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.maxSteps);
    expect(steps[0]!.delayMs).toBe(0);
    expect(steps[steps.length - 1]).toMatchObject({ x: 640, y: 420 });

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      expect(Number.isInteger(step.x)).toBe(true);
      expect(Number.isInteger(step.y)).toBe(true);
      expect(step.x).toBeGreaterThanOrEqual(0);
      expect(step.x).toBeLessThan(viewport.width);
      expect(step.y).toBeGreaterThanOrEqual(0);
      expect(step.y).toBeLessThan(viewport.height);
      if (i > 0) {
        expect(step.delayMs).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.stepDelayMs[0]);
        expect(step.delayMs).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.stepDelayMs[1]);
        expect(step.x === steps[i - 1]!.x && step.y === steps[i - 1]!.y).toBe(false);
      }
    }

    // Already on target pixel -> no steps needed.
    expect(planPointerPath({ x: 100, y: 200 }, { x: 100, y: 200 }, viewport, DEFAULT_AGENT_POINTER_MOTION, rng)).toEqual([]);

    // First-move origin stays inside the viewport and away from a center target.
    const origin = initialPointerOrigin({ x: 400, y: 300 }, viewport, rng);
    expect(origin.x).toBeGreaterThanOrEqual(0);
    expect(origin.x).toBeLessThan(viewport.width);
    expect(Math.hypot(origin.x - 400, origin.y - 300)).toBeGreaterThanOrEqual(30);
  });
});
