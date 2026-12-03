import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, sharedTexture: {} }));

const { popupBounds, popupTitle, POPUP_WINDOW_LIMITS } = await import('./browser-popup-window');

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

  it('falls back to the host or a placeholder', () => {
    expect(popupTitle('https://idp.example/', '')).toBe('idp.example');
    expect(popupTitle('https://idp.example/', 'idp.example')).toBe('idp.example');
    expect(popupTitle('about:blank', '')).toBe('Popup');
  });
});
