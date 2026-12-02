import { describe, expect, it } from 'vitest';
import { normalizeBrowserSettings, DEFAULT_BROWSER_SETTINGS } from './browser-settings';
import { browserTabId, browserTabUuid, isBrowserTabUuid } from './browser-tab-id';
import { browserHostLabel, normalizeBrowserUrl, resolveAddressBarInput, sanitizeBrowserSiteName, sanitizeBrowserTitle } from './browser-url';

const SEARCH = 'https://search.example/?q={query}';

describe('resolveAddressBarInput', () => {
  it.each([
    ['example.com', 'https://example.com/'],
    ['example.com/path?x=1', 'https://example.com/path?x=1'],
    ['https://example.com', 'https://example.com/'],
    ['localhost:4200', 'http://localhost:4200/'],
    ['localhost', 'http://localhost/'],
    ['app.localhost:3000/x', 'http://app.localhost:3000/x'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['about:blank', 'about:blank'],
  ])('opens %s as %s', (text, url) => {
    expect(resolveAddressBarInput(text, SEARCH)).toEqual({ kind: 'url', url });
  });

  it('searches plain words and phrases', () => {
    expect(resolveAddressBarInput('angular signals', SEARCH)).toEqual({ kind: 'search', url: 'https://search.example/?q=angular%20signals' });
    expect(resolveAddressBarInput('typescript', SEARCH).kind).toBe('search');
  });

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'nemo-asset://workspace/?path=x', 'chrome://settings'])(
    'refuses %s instead of searching it',
    (text) => {
      expect(resolveAddressBarInput(text, SEARCH).kind).toBe('blocked');
    },
  );

  it('falls back to the default engine when the template has no placeholder', () => {
    const result = resolveAddressBarInput('cats', 'https://broken.example/');
    expect(result.kind).toBe('search');
    expect(result.kind === 'search' && result.url).toContain('duckduckgo.com');
  });
});

describe('normalizeBrowserUrl', () => {
  it('keeps http(s) and about:blank, drops everything else', () => {
    expect(normalizeBrowserUrl('https://a.example/x#frag')).toBe('https://a.example/x#frag');
    expect(normalizeBrowserUrl('https://a.example/x#frag', { stripHash: true })).toBe('https://a.example/x');
    expect(normalizeBrowserUrl('about:blank')).toBe('about:blank');
    expect(normalizeBrowserUrl('ftp://a.example/')).toBeNull();
    expect(normalizeBrowserUrl('https://user:pw@a.example/')).toBeNull();
    expect(normalizeBrowserUrl('https://a.example/' + 'x'.repeat(3000))).toBeNull();
    expect(normalizeBrowserUrl(42)).toBeNull();
  });
});

describe('sanitizeBrowserTitle', () => {
  it('strips control characters and caps length', () => {
    expect(sanitizeBrowserTitle('A\u0000B\nC')).toBe('A B C');
    expect(sanitizeBrowserTitle('x'.repeat(500))).toHaveLength(200);
    expect(sanitizeBrowserTitle(undefined)).toBe('');
  });
});

describe('sanitizeBrowserSiteName', () => {
  it('keeps short names and refuses long ones', () => {
    expect(sanitizeBrowserSiteName('  Git\nHub ')).toBe('Git Hub');
    expect(sanitizeBrowserSiteName('x'.repeat(40))).toHaveLength(40);
    expect(sanitizeBrowserSiteName('x'.repeat(41))).toBe('');
    expect(sanitizeBrowserSiteName(42)).toBe('');
  });
});

describe('browserHostLabel', () => {
  it('drops www. and ignores non-web URLs', () => {
    expect(browserHostLabel('https://www.github.com/a')).toBe('github.com');
    expect(browserHostLabel('http://localhost:4200/')).toBe('localhost');
    expect(browserHostLabel('about:blank')).toBe('');
    expect(browserHostLabel('not a url')).toBe('');
  });
});

describe('browser tab ids', () => {
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  it('round-trips the grid id', () => {
    expect(browserTabId(uuid)).toBe(`browser:${uuid}`);
    expect(browserTabUuid(`browser:${uuid}`)).toBe(uuid);
    expect(browserTabUuid('browser:not-a-uuid')).toBeNull();
    expect(browserTabUuid(`file:rel:${uuid}`)).toBeNull();
    expect(isBrowserTabUuid(uuid.toUpperCase())).toBe(false);
  });
});

describe('normalizeBrowserSettings', () => {
  it('fills defaults and clamps values', () => {
    expect(normalizeBrowserSettings(undefined)).toEqual(DEFAULT_BROWSER_SETTINGS);
    const s = normalizeBrowserSettings({
      homepage: 'javascript:alert(1)',
      searchUrlTemplate: 'no placeholder',
      frameRate: 500,
      maxDeviceScaleFactor: 0,
      userAgent: 'Bad\nUA',
      agentViewport: { width: 10, height: 99999 },
      hardwareAcceleration: false,
      idleUnloadMinutes: -5,
      maxActiveTabs: 99,
      recording: { enabled: true, includeTypedText: 'yes', frameIntervalMs: 1 },
    });
    expect(s.homepage).toBe('about:blank');
    expect(s.searchUrlTemplate).toBe(DEFAULT_BROWSER_SETTINGS.searchUrlTemplate);
    expect(s.frameRate).toBe(60);
    expect(s.maxDeviceScaleFactor).toBe(1);
    expect(s.userAgent).toBe('');
    expect(s.agentViewport).toEqual({ width: 320, height: 1600 });
    expect(s.hardwareAcceleration).toBe(false);
    expect(s.idleUnloadMinutes).toBe(0);
    expect(s.maxActiveTabs).toBe(20);
    expect(s.recording).toEqual({ enabled: true, includeTypedText: false, frameIntervalMs: 200 });
  });
});
