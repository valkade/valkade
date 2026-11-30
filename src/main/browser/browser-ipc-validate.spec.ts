import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  parseAttachView,
  parseBrowserInputEvent,
  parseCreateTab,
  parseFind,
  parseHistoryAction,
  parseViewport,
} from './browser-ipc-validate';
import { PermissionBroker } from './browser-permissions';
import { safeDownloadName, uniqueDownloadPath } from './browser-downloads';
import { fetchFaviconDataUrl } from './favicon';
import { stripEmbedderTokens } from './user-agent';

vi.mock('electron', () => ({ app: { getPath: () => '/downloads', userAgentFallback: '', getName: () => 'valkade' }, shell: {} }));

const TAB = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('browser IPC validation', () => {
  it('accepts well-formed requests', () => {
    expect(parseCreateTab({ tabId: TAB, url: 'https://a.example', title: 'Example', ephemeral: true })).toEqual({
      tabId: TAB,
      url: 'https://a.example',
      title: 'Example',
      ephemeral: true,
    });
    expect(parseViewport({ width: 800, height: 600, scaleFactor: 2 })).toEqual({ width: 800, height: 600, scaleFactor: 2 });
    expect(parseAttachView({ tabId: TAB, viewport: { width: 1, height: 1, scaleFactor: 1 }, visible: true })).not.toBeNull();
    expect(parseAttachView({ tabId: TAB, viewport: { width: 1, height: 1, scaleFactor: 1 }, visible: true, supportsSharedTexture: true })).toMatchObject({ supportsSharedTexture: true });
    expect(parseAttachView({ tabId: TAB, viewport: { width: 1, height: 1, scaleFactor: 1 }, visible: true, supportsSharedTexture: 'yes' })).toBeNull();
    expect(parseHistoryAction('reload-hard')).toBe('reload-hard');
    expect(parseFind({ tabId: TAB, text: 'x', forward: true, findNext: false })).not.toBeNull();
  });

  it.each([
    [{ tabId: 'nope' }],
    [{ tabId: TAB, url: 5 }],
    [{ tabId: TAB, viewport: { width: Infinity, height: 1, scaleFactor: 1 } }],
    [null],
  ])('rejects bad create requests %#', (raw) => {
    expect(parseCreateTab(raw)).toBeNull();
  });

  it('validates input events strictly', () => {
    const mouse = { kind: 'mouse', type: 'down', x: 1, y: 2, button: 'left', buttons: ['left'], clickCount: 1, modifiers: ['shift'] };
    expect(parseBrowserInputEvent(mouse)).toEqual(mouse);
    expect(parseBrowserInputEvent({ ...mouse, modifiers: ['hyper'] })).toBeNull();
    expect(parseBrowserInputEvent({ ...mouse, x: Number.NaN })).toBeNull();
    expect(parseBrowserInputEvent({ ...mouse, buttons: ['left', 'thumb'] })).toBeNull();
    expect(parseBrowserInputEvent({ kind: 'key', type: 'down', key: 'a', code: 'KeyA', modifiers: [], repeat: false })).not.toBeNull();
    expect(parseBrowserInputEvent({ kind: 'key', type: 'press', key: 'a', code: 'KeyA', modifiers: [], repeat: false })).toBeNull();
    expect(parseBrowserInputEvent({ kind: 'text', text: 'x'.repeat(4001) })).toBeNull();
    expect(parseBrowserInputEvent({ kind: 'eval', code: 'alert(1)' })).toBeNull();
  });
});

describe('PermissionBroker', () => {
  const contents = (url: string) => ({ getURL: () => url }) as never;

  it('prompts once per origin, remembers, and never grants agent tabs', () => {
    const pushed: unknown[] = [];
    let actor: 'user' | 'agent' = 'user';
    const broker = new PermissionBroker({ tabForWebContents: () => ({ tabId: TAB, actor }) }, (r) => pushed.push(r));
    const cb = vi.fn();
    broker.handleRequest(contents('https://a.example/x'), 'geolocation', cb, {});
    expect(pushed).toHaveLength(1);
    const request = pushed[0] as { requestId: string; origin: string };
    expect(request.origin).toBe('https://a.example');
    broker.respond(request.requestId, true, true);
    expect(cb).toHaveBeenCalledWith(true);
    const again = vi.fn();
    broker.handleRequest(contents('https://a.example/y'), 'geolocation', again, {});
    expect(again).toHaveBeenCalledWith(true);
    expect(broker.handleCheck(contents('https://a.example/'), 'geolocation', 'https://a.example')).toBe(true);
    actor = 'agent';
    const agentCb = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'geolocation', agentCb, {});
    expect(agentCb).toHaveBeenCalledWith(false);
  });

  it('always denies risky capabilities and allows sanitized clipboard writes', () => {
    const broker = new PermissionBroker({ tabForWebContents: () => ({ tabId: TAB, actor: 'user' }) }, vi.fn());
    for (const permission of ['fullscreen', 'notifications', 'openExternal', 'pointerLock', 'midiSysex']) {
      const cb = vi.fn();
      broker.handleRequest(contents('https://a.example/'), permission, cb, {});
      expect(cb).toHaveBeenCalledWith(false);
    }
    const cb = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'clipboard-sanitized-write', cb, {});
    expect(cb).toHaveBeenCalledWith(true);
  });

  it('denies open prompts when the tab closes', () => {
    const broker = new PermissionBroker({ tabForWebContents: () => ({ tabId: TAB, actor: 'user' }) }, vi.fn());
    const cb = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', cb, { mediaTypes: ['video'] });
    broker.denyForTab(TAB);
    expect(cb).toHaveBeenCalledWith(false);
  });
});

describe('download names', () => {
  it('never yields a path or reserved name', () => {
    expect(safeDownloadName('../../evil.exe')).toBe('evil.exe');
    expect(safeDownloadName('a<b>:c?.txt')).toBe('a_b__c_.txt');
    expect(safeDownloadName('CON.txt')).toBe('download-CON.txt');
    expect(safeDownloadName('...')).toBe('download');
    const taken = new Set(['/d/report.pdf', '/d/report (1).pdf'].map((p) => p.replace(/\//g, path.sep)));
    const result = uniqueDownloadPath('/d', 'report.pdf', (p) => taken.has(p));
    expect(result.endsWith('report (2).pdf')).toBe(true);
  });
});

describe('user agent', () => {
  it('drops Electron and app tokens', () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) valkade/0.6.4 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36';
    expect(stripEmbedderTokens(ua, 'valkade')).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
  });
});

describe('favicon security and bounds', () => {
  it('refuses private-network favicon URLs for agent-driven tabs before fetching', async () => {
    const fetch = vi.fn();
    const result = await fetchFaviconDataUrl({ fetch } as never, 'http://169.254.169.254/favicon.ico', 'agent');
    expect(result).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('aborts chunked favicon responses exceeding MAX_BYTES', async () => {
    let chunksServed = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksServed++;
        controller.enqueue(new Uint8Array(128 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const ses = {
      fetch: vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })),
    };
    const result = await fetchFaviconDataUrl(ses as never, 'http://127.0.0.1:9999/icon.png', 'user');
    expect(result).toBeNull();
    expect(cancelled).toBe(true);
    // ReadableStream pre-pulls 1 chunk (highWaterMark=1), so 3 reads + 1 buffered = at most 4 chunks.
    expect(chunksServed).toBeLessThanOrEqual(4);
  });
});
