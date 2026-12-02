import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ once: vi.fn(), config: vi.fn() }));
vi.mock('electron', () => ({ app: { once: mocks.once } }));
vi.mock('../config/load-save', () => ({ loadConfigSync: mocks.config }));

import { BrowserAgentError } from './browser-errors';
import { browserBrokerEnvironment, setBrowserAgentControllerFactory, startBrowserBroker } from './browser-broker';

const TAB = '0f8fad5b-d9cb-469f-a165-70867728950e';
const agent = {
  listTabs: vi.fn(),
  snapshot: vi.fn(),
  screenshot: vi.fn(),
  waitFor: vi.fn(),
  navigate: vi.fn(),
  click: vi.fn(),
  hover: vi.fn(),
  type: vi.fn(),
  scroll: vi.fn(),
  pressKey: vi.fn(),
  history: vi.fn(),
  videoState: vi.fn(),
  videoOverlays: vi.fn(),
  videoControl: vi.fn(),
};

async function call(op: string, body: unknown, headers: Record<string, string> = {}) {
  const env = browserBrokerEnvironment();
  return fetch(`${env.BROWSER_URL}/${op}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { Authorization: `Bearer ${env.BROWSER_TOKEN}`, ...headers },
  });
}

beforeEach(async () => {
  for (const fn of Object.values(agent)) fn.mockReset();
  mocks.config.mockReturnValue({ workspaceTools: { allowBrowserControl: true } });
  setBrowserAgentControllerFactory(() => agent as never);
  await startBrowserBroker();
});

afterAll(() => {
  const quit = mocks.once.mock.calls.find((c) => c[0] === 'will-quit');
  quit?.[1]();
});

describe('browser broker', () => {
  it('serves on loopback with its own token', () => {
    const env = browserBrokerEnvironment();
    expect(env.BROWSER_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/browser$/);
    expect(env.BROWSER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects missing tokens, browser origins, and unknown routes before doing anything', async () => {
    const env = browserBrokerEnvironment();
    expect((await fetch(`${env.BROWSER_URL}/tabs`, { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await call('tabs', { session_id: 's' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('evaluate', { session_id: 's' })).status).toBe(404);
    expect((await fetch(`${env.BROWSER_URL}/tabs`, { headers: { Authorization: `Bearer ${env.BROWSER_TOKEN}` } })).status).toBe(404);
    expect(agent.listTabs).not.toHaveBeenCalled();
  });

  it('re-reads the setting on every request', async () => {
    mocks.config.mockReturnValue({ workspaceTools: { allowBrowserControl: false } });
    const res = await call('tabs', { session_id: 's' });
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('browser_disabled');
    expect(agent.listTabs).not.toHaveBeenCalled();
  });

  it('validates bodies', async () => {
    expect((await call('tabs', 'not json')).status).toBe(400);
    expect((await call('tabs', {})).status).toBe(400);
    expect((await call('click', { session_id: 's', ref: 'button', tab_id: TAB })).status).toBe(400);
    expect((await call('click', { session_id: 's', ref: 'e1', tab_id: '../x' })).status).toBe(400);
    expect((await call('type', { session_id: 's', ref: 'e1', text: 'x'.repeat(5000) })).status).toBe(400);
    expect((await call('type', { session_id: 's', ref: 'e1', text: 'x'.repeat(20_000) })).status).toBe(413);
    expect((await call('navigate', { session_id: 's' })).status).toBe(400);
    expect((await call('click', { session_id: 's', ref: 'e1', button: 'side' })).status).toBe(400);
    expect((await call('click', { session_id: 's', ref: 'e1', click_count: 3 })).status).toBe(400);
    expect((await call('scroll', { session_id: 's', direction: 'diag' })).status).toBe(400);
    expect((await call('scroll', { session_id: 's', amount: 99999 })).status).toBe(400);
    expect((await call('key', { session_id: 's', key: 'NotAKey' })).status).toBe(400);
    expect((await call('key', { session_id: 's', key: 'v', modifiers: ['ctrl'] })).status).toBe(403);
    expect((await call('history', { session_id: 's', action: 'close' })).status).toBe(400);
    expect((await call('wait', { session_id: 's', timeout_ms: 99_999 })).status).toBe(400);
    expect((await call('snapshot', { session_id: 's', max_chars: -10 })).status).toBe(400);
    expect((await call('snapshot', { session_id: 's', max_chars: 50 })).status).toBe(400);
    expect((await call('screenshot', { session_id: 's', full_page: 'yes' })).status).toBe(400);
    expect((await call('screenshot', { session_id: 's', ref: 'bad' })).status).toBe(400);
    expect((await call('screenshot', { session_id: 's', ref: 'e4', full_page: true })).status).toBe(400);
    expect((await call('video_state', { session_id: 's', ref: 'e1', video_index: 0 })).status).toBe(400);
    expect((await call('video_state', { session_id: 's', video_index: -1 })).status).toBe(400);
    expect((await call('video_state', { session_id: 's', include_cues: 'yes' })).status).toBe(400);
    expect((await call('video_state', { session_id: 's', include_controls: 'yes' })).status).toBe(400);
    expect((await call('video_overlays', { session_id: 's', ref: 'e1', video_index: 0 })).status).toBe(400);
    expect((await call('video_overlays', { session_id: 's', video_index: -1 })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'explode' })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'seek' })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'seek', time_seconds: 10, delta_seconds: 5 })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'set_rate', rate: 9 })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'set_volume', volume: 2 })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'step_frame', frames: 0 })).status).toBe(400);
    expect((await call('video_control', { session_id: 's', action: 'captions' })).status).toBe(400);
    expect(agent.click).not.toHaveBeenCalled();
    expect(agent.pressKey).not.toHaveBeenCalled();
    expect(agent.screenshot).not.toHaveBeenCalled();
    expect(agent.videoState).not.toHaveBeenCalled();
    expect(agent.videoOverlays).not.toHaveBeenCalled();
    expect(agent.videoControl).not.toHaveBeenCalled();
  });

  it('runs operations and shapes results', async () => {
    agent.listTabs.mockReturnValue([{ tabId: TAB, url: 'https://a.example/', title: 'A', loading: false, controller: 'user', current: false }]);
    expect(await (await call('tabs', { session_id: 's1' })).json()).toEqual({ tabs: agent.listTabs.mock.results[0]!.value });
    agent.navigate.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A', httpStatus: 200 });
    expect(await (await call('navigate', { session_id: 's1', url: 'https://a.example' })).json())
      .toEqual({ tab_id: TAB, url: 'https://a.example/', title: 'A', http_status: 200 });
    expect(agent.navigate).toHaveBeenCalledWith('s1', { url: 'https://a.example' });
    agent.click.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A', navigated: false });
    await call('click', { session_id: 's1', tab_id: TAB, ref: 'e2', button: 'right', click_count: 2 });
    expect(agent.click).toHaveBeenCalledWith('s1', { tabId: TAB, ref: 'e2', button: 'right', clickCount: 2 });
    agent.hover.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A' });
    await call('hover', { session_id: 's1', tab_id: TAB, ref: 'e2', expect_label: 'button "Menu"' });
    expect(agent.hover).toHaveBeenCalledWith('s1', { tabId: TAB, ref: 'e2', expectLabel: 'button "Menu"' });
    agent.scroll.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A' });
    await call('scroll', { session_id: 's1', tab_id: TAB, direction: 'down', amount: 600, ref: 'e5' });
    expect(agent.scroll).toHaveBeenCalledWith('s1', { tabId: TAB, direction: 'down', amount: 600, ref: 'e5' });
    agent.pressKey.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A', navigated: false });
    await call('key', { session_id: 's1', tab_id: TAB, key: 'esc', modifiers: ['shift'] });
    expect(agent.pressKey).toHaveBeenCalledWith('s1', { tabId: TAB, key: 'Escape', modifiers: ['shift'] });
    agent.history.mockResolvedValue({ tabId: TAB, url: 'https://a.example/prev', title: 'Prev', httpStatus: 200, navigated: true });
    expect(await (await call('history', { session_id: 's1', tab_id: TAB, action: 'back' })).json())
      .toEqual({ tab_id: TAB, url: 'https://a.example/prev', title: 'Prev', http_status: 200, navigated: true });
    agent.waitFor.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A', matched: true });
    expect(await (await call('wait', { session_id: 's1', tab_id: TAB, text: 'Ready', url_contains: '/dash', timeout_ms: 2000 })).json())
      .toEqual({ tab_id: TAB, url: 'https://a.example/', title: 'A', matched: true });
    expect(agent.waitFor).toHaveBeenCalledWith('s1', { tabId: TAB, text: 'Ready', urlContains: '/dash', timeoutMs: 2000 });
    agent.type.mockResolvedValue({ tabId: TAB, url: 'https://a.example/', title: 'A', navigated: true });
    await call('type', { session_id: 's1', tab_id: TAB, ref: 'e3', text: 'hi', submit: true, expect_label: 'textbox "Q"' });
    expect(agent.type).toHaveBeenCalledWith('s1', { tabId: TAB, ref: 'e3', text: 'hi', submit: true, expectLabel: 'textbox "Q"' });
    agent.screenshot.mockResolvedValue({
      tabId: TAB, url: 'https://a.example/', title: 'A', width: 800, height: 4096, fullPage: true,
      imageUrl: `nemo-asset://capture/${'a'.repeat(32)}.png`, mimeType: 'image/jpeg', dataBase64: 'AAAA',
    });
    expect(await (await call('screenshot', { session_id: 's1', tab_id: TAB, full_page: true })).json()).toEqual({
      tab_id: TAB, url: 'https://a.example/', title: 'A', width: 800, height: 4096, full_page: true,
      image_url: `nemo-asset://capture/${'a'.repeat(32)}.png`, mime_type: 'image/jpeg', data_base64: 'AAAA',
    });
    expect(agent.screenshot).toHaveBeenCalledWith('s1', { tabId: TAB, fullPage: true });
    agent.screenshot.mockResolvedValueOnce({
      tabId: TAB, url: 'https://a.example/', title: 'A', width: 320, height: 240, fullPage: false,
      ref: 'e4', label: 'image "Logo"',
      imageUrl: `nemo-asset://capture/${'b'.repeat(32)}.png`, mimeType: 'image/png', dataBase64: 'BBBB',
    });
    expect(await (await call('screenshot', { session_id: 's1', tab_id: TAB, ref: 'e4', expect_label: 'image "Logo"' })).json()).toEqual({
      tab_id: TAB, url: 'https://a.example/', title: 'A', width: 320, height: 240, full_page: false,
      ref: 'e4', label: 'image "Logo"',
      image_url: `nemo-asset://capture/${'b'.repeat(32)}.png`, mime_type: 'image/png', data_base64: 'BBBB',
    });
    expect(agent.screenshot).toHaveBeenLastCalledWith('s1', { tabId: TAB, ref: 'e4', expectLabel: 'image "Logo"' });
    await call('screenshot', { session_id: 's1' });
    expect(agent.screenshot).toHaveBeenLastCalledWith('s1', {});
    agent.videoState.mockResolvedValue({
      tabId: TAB, url: 'https://a.example/watch', title: 'Watch',
      videos: [{ index: 0, ref: 'e7', paused: true, currentTime: 5, duration: 60 }],
      refs: { e7: 'video "Demo"' }, generation: 2,
    });
    expect(await (await call('video_state', { session_id: 's1', tab_id: TAB, include_cues: false, include_controls: false })).json()).toEqual({
      tab_id: TAB, url: 'https://a.example/watch', title: 'Watch',
      videos: [{ index: 0, ref: 'e7', paused: true, currentTime: 5, duration: 60 }],
      refs: { e7: 'video "Demo"' }, generation: 2,
    });
    expect(agent.videoState).toHaveBeenCalledWith('s1', { tabId: TAB, includeCues: false, includeControls: false });
    agent.videoOverlays.mockResolvedValue({
      tabId: TAB, url: 'https://a.example/watch', title: 'Watch',
      adDetected: true,
      adPod: { current: 1, total: 2, remainingAfterCurrent: 1 },
      adRemainingSeconds: 15,
      videos: [{ videoIndex: 0, videoRef: 'e7', label: 'video "Demo"', frame: 'main', adDetected: true, adPod: { current: 1, total: 2, remainingAfterCurrent: 1 }, adRemainingSeconds: 15, adSignals: ['ad-showing'], overlays: [] }],
      detachedOverlays: [],
      refs: { e7: 'video "Demo"', e8: 'button "Skip Ad"' }, generation: 2,
    });
    expect(await (await call('video_overlays', { session_id: 's1', tab_id: TAB, video_index: 0 })).json()).toEqual({
      tab_id: TAB, url: 'https://a.example/watch', title: 'Watch',
      ad_detected: true,
      ad_pod: { current: 1, total: 2, remainingAfterCurrent: 1 },
      ad_remaining_seconds: 15,
      videos: [{ videoIndex: 0, videoRef: 'e7', label: 'video "Demo"', frame: 'main', adDetected: true, adPod: { current: 1, total: 2, remainingAfterCurrent: 1 }, adRemainingSeconds: 15, adSignals: ['ad-showing'], overlays: [] }],
      detached_overlays: [],
      refs: { e7: 'video "Demo"', e8: 'button "Skip Ad"' }, generation: 2,
    });
    expect(agent.videoOverlays).toHaveBeenCalledWith('s1', { tabId: TAB, videoIndex: 0 });
    agent.videoControl.mockResolvedValue({
      tabId: TAB, url: 'https://a.example/watch', title: 'Watch',
      action: 'seek', video: { index: 0, ref: 'e7', paused: false, currentTime: 30, duration: 60 },
      refs: { e7: 'video "Demo"' }, generation: 2,
    });
    expect(await (await call('video_control', {
      session_id: 's1', tab_id: TAB, action: 'seek', ref: 'e7', time_seconds: 30,
    })).json()).toEqual({
      tab_id: TAB, url: 'https://a.example/watch', title: 'Watch',
      action: 'seek', video: { index: 0, ref: 'e7', paused: false, currentTime: 30, duration: 60 },
      refs: { e7: 'video "Demo"' }, generation: 2,
    });
    expect(agent.videoControl).toHaveBeenCalledWith('s1', { tabId: TAB, action: 'seek', ref: 'e7', timeSeconds: 30 });
  });

  it('maps agent errors to fixed codes', async () => {
    agent.click.mockRejectedValueOnce(new BrowserAgentError('USER_TOOK_OVER', 'x'));
    let res = await call('click', { session_id: 's', ref: 'e1', tab_id: TAB });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('user_control');
    agent.type.mockRejectedValueOnce(new BrowserAgentError('SENSITIVE_FIELD', 'pw'));
    res = await call('type', { session_id: 's', ref: 'e1', text: 'x', tab_id: TAB });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('sensitive_field');
    agent.snapshot.mockRejectedValueOnce(new BrowserAgentError('CDP_ERROR', 'page secret text'));
    res = await call('snapshot', { session_id: 's' });
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('page secret text');
    agent.snapshot.mockRejectedValueOnce(new Error('boom: secret'));
    res = await call('snapshot', { session_id: 's' });
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });

  it('limits concurrent calls per session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    agent.snapshot.mockImplementation(async () => {
      await gate;
      return { tabId: TAB, url: '', title: '', text: '', refs: {}, refCount: 0, truncated: false, generation: 1 };
    });
    const pending = [1, 2, 3].map(() => call('snapshot', { session_id: 'busy' }));
    await new Promise((r) => setTimeout(r, 50));
    const fourth = await call('snapshot', { session_id: 'busy' });
    expect(fourth.status).toBe(429);
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200]);
  });
});
