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
import { MemoryPermissionStore, PermissionBroker } from './browser-permissions';
import { DownloadController, safeDownloadName, uniqueDownloadPath } from './browser-downloads';
import { fetchFaviconDataUrl } from './favicon';
import { withoutAppToken } from './user-agent';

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

  it('remembers media per device type and keeps private-profile answers apart', () => {
    const pushed: Array<{ requestId: string }> = [];
    const broker = new PermissionBroker({ tabForWebContents: () => ({ tabId: TAB, actor: 'user' }) }, (r) => pushed.push(r));
    broker.handleRequest(contents('https://a.example/'), 'media', vi.fn(), { mediaTypes: ['audio'] });
    broker.respond(pushed[0]!.requestId, true, true);
    // Allowing the mic must not silently grant the camera (or mic + camera).
    const camera = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', camera, { mediaTypes: ['video'] });
    expect(camera).not.toHaveBeenCalled();
    expect(pushed).toHaveLength(2);
    const both = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', both, { mediaTypes: ['audio', 'video'] });
    expect(both).not.toHaveBeenCalled();
    const mic = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', mic, { mediaTypes: ['audio'] });
    expect(mic).toHaveBeenCalledWith(true);
    expect(broker.handleCheck(contents('https://a.example/'), 'media', 'https://a.example', { mediaType: 'audio' })).toBe(true);
    expect(broker.handleCheck(contents('https://a.example/'), 'media', 'https://a.example', { mediaType: 'video' })).toBe(false);

    // A private profile has its own store: the normal profile's answer does not carry over.
    const privateStore = new MemoryPermissionStore();
    const privateMic = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', privateMic, { mediaTypes: ['audio'] }, privateStore);
    expect(privateMic).not.toHaveBeenCalled();
    broker.respond(pushed[pushed.length - 1]!.requestId, false, true);
    expect(privateMic).toHaveBeenCalledWith(false);
    expect(privateStore.get('https://a.example', 'media:audio')).toBe(false);
    const normalMic = vi.fn();
    broker.handleRequest(contents('https://a.example/'), 'media', normalMic, { mediaTypes: ['audio'] });
    expect(normalMic).toHaveBeenCalledWith(true);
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

describe('DownloadController', () => {
  it('gives concurrent same-name downloads distinct save paths until one is done', () => {
    const controller = new DownloadController({ tabForWebContents: () => ({ tabId: TAB, actor: 'user' }) }, vi.fn(), vi.fn());
    const fakeItem = () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      return {
        savePath: '',
        getFilename: () => 'report.pdf',
        setSavePath(p: string) { this.savePath = p; },
        getReceivedBytes: () => 0,
        getTotalBytes: () => 0,
        cancel: vi.fn(),
        on: vi.fn(),
        once: (event: string, fn: (...args: unknown[]) => void) => handlers.set(event, fn),
        finish: () => handlers.get('done')?.({}, 'completed'),
      };
    };
    const a = fakeItem();
    const b = fakeItem();
    controller.handle(a as never, {} as never);
    controller.handle(b as never, {} as never);
    expect(path.basename(a.savePath)).toBe('report.pdf');
    expect(path.basename(b.savePath)).toBe('report (1).pdf');
    a.finish();
    const c = fakeItem();
    controller.handle(c as never, {} as never);
    expect(path.basename(c.savePath)).toBe('report.pdf');
  });
});

describe('user agent', () => {
  it('drops only the app token and stays honest about being Electron', () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) valkade/0.7.1 Chrome/156.0.8078.80 Electron/45.2.2 Safari/537.36';
    expect(withoutAppToken(ua, 'valkade')).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.80 Electron/45.2.2 Safari/537.36');
  });

  it('matches the app name case-insensitively and ignores surrounding whitespace', () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ValkAde/0.7.1 Chrome/156.0.8078.80 Electron/45.2.2 Safari/537.36';
    expect(withoutAppToken(ua, 'valkade')).not.toMatch(/valkade/i);
    expect(withoutAppToken(ua, ' valkade ')).not.toMatch(/valkade/i);
  });

  it("never strips engine tokens when the app is unnamed (Electron's default name)", () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.80 Electron/45.2.2 Safari/537.36';
    expect(withoutAppToken(ua, 'Electron')).toBe(ua);
    expect(withoutAppToken(ua, '')).toBe(ua);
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
