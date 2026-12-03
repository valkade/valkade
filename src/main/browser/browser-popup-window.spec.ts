import { describe, expect, it, vi } from 'vitest';

const createdWindows: Array<{
  title: string;
  destroyed: boolean;
  setTitle: ReturnType<typeof vi.fn>;
  setMenu: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  wcHandlers: Map<string, (...args: unknown[]) => void>;
  windowOpenHandler?: (details: { url: string }) => { action: string };
  url: string;
}> = [];

vi.mock('electron', () => ({
  app: {},
  BrowserWindow: class {
    title = '';
    destroyed = false;
    url = 'about:blank';
    wcHandlers = new Map<string, (...args: unknown[]) => void>();
    windowOpenHandler?: (details: { url: string }) => { action: string };
    setTitle = vi.fn((t: string) => { this.title = t; });
    setMenu = vi.fn();
    close = vi.fn(() => { this.destroyed = true; });
    isDestroyed = () => this.destroyed;
    webContents = {
      getURL: () => this.url,
      setWebRTCIPHandlingPolicy: vi.fn(),
      setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => {
        this.windowOpenHandler = fn;
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        this.wcHandlers.set(event, fn);
      },
    };
    constructor(opts: { title?: string }) {
      this.title = opts.title ?? '';
      createdWindows.push(this);
    }
  },
  sharedTexture: {},
}));

const { createBrowserPopupWindow, popupBounds, popupTitle, POPUP_WINDOW_LIMITS } = await import('./browser-popup-window');

describe('popupBounds', () => {
  it('uses the requested size, centered horizontally over the app window', () => {
    expect(popupBounds({ width: 500, height: 600 }, { x: 100, y: 50, width: 1600, height: 1000 })).toEqual({
      x: 650,
      y: 183,
      width: 500,
      height: 600,
    });
  });

  it('clamps sizes a page could abuse and fills in missing ones', () => {
    const huge = popupBounds({ width: 99999, height: 1 }, null);
    expect(huge.width).toBe(POPUP_WINDOW_LIMITS.maxWidth);
    expect(huge.height).toBe(POPUP_WINDOW_LIMITS.minHeight);
    expect(popupBounds({}, null)).toMatchObject({ width: 520, height: 640 });
    expect(popupBounds({ width: Number.NaN, height: -5 }, null)).toMatchObject({ width: 520, height: 640 });
  });
});

describe('popupTitle', () => {
  it('always leads with the host so a sign-in form cannot hide where it is', () => {
    expect(popupTitle('https://accounts.google.com/o/oauth2/v2/auth?x=1', 'Sign in - Google Accounts')).toBe(
      'accounts.google.com | Sign in - Google Accounts',
    );
  });

  it('flags pages that are not HTTPS and shows punycode hosts as is', () => {
    expect(popupTitle('http://login.example/', 'Log in')).toBe('Not secure: login.example | Log in');
    expect(popupTitle('https://xn--ggle-0nda.example/', 'Google')).toBe('xn--ggle-0nda.example | Google');
  });

  it('strips BiDi override and control characters from the page title', () => {
    expect(popupTitle('https://evil.example/', '\u202Eaccounts.google.com\u0007')).toBe(
      'evil.example | accounts.google.com',
    );
  });

  it('falls back to the host or a placeholder', () => {
    expect(popupTitle('https://idp.example/', '')).toBe('idp.example');
    expect(popupTitle('https://idp.example/', 'idp.example')).toBe('idp.example');
    expect(popupTitle('about:blank', '')).toBe('Popup');
  });
});

describe('createBrowserPopupWindow', () => {
  it('rate-limits nested window.open calls and refreshes title on dom-ready', () => {
    createdWindows.length = 0;
    const opened: string[] = [];
    createBrowserPopupWindow({}, null, { onWindowOpen: (url) => opened.push(url) });
    const win = createdWindows[0]!;
    for (let i = 0; i < 6; i++) {
      expect(win.windowOpenHandler!({ url: `https://example.com/${i}` })).toEqual({ action: 'deny' });
    }
    expect(opened).toEqual(['https://example.com/0', 'https://example.com/1', 'https://example.com/2']);

    win.wcHandlers.get('dom-ready')?.();
    expect(win.title).toBe('Popup');
  });
});
