import { app, session } from 'electron';
import { captureUserAgent } from '../web/screenshot-network';

/**
 * Electron's UA without the app's own token (`valkade/0.7.1`), so sites don't learn which app this
 * is, but otherwise honest: `Chrome/<full version> Electron/<version>`.
 *
 * Don't pass it off as Chrome. Google's sign-in rejects a UA claiming plain Chrome when everything
 * else (`Sec-CH-UA` brands without "Google Chrome", no `window.chrome.app`, …) says Chromium: tested
 * side by side, stock Electron signed in and the same Electron with a Chrome-looking UA got "This
 * browser or app may not be secure".
 */
export function withoutAppToken(ua: string, appName: string): string {
  const name = appName.trim();
  // An unnamed app is called "Electron": never strip the engine's own tokens.
  if (!name || /^(mozilla|applewebkit|chrome|electron|safari)$/i.test(name)) return ua.trim();
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ua
    .replace(new RegExp(`\\s${escaped}\\/\\S+`, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

let nativeFallback: string | null = null;
let defaultSessionPinned = false;

/** Electron's own UA, read before {@link applyAppUserAgentFallback} first replaces it. */
function nativeUserAgent(): string {
  nativeFallback ??= app.userAgentFallback;
  return nativeFallback;
}

/** The UA browser sessions send: a valid override, else Electron's own without the app token. */
export function browserUserAgent(override: string): string {
  if (override.trim()) {
    try {
      return captureUserAgent(override);
    } catch {
      // Fall through to the default; settings normalization already rejects most bad values.
    }
  }
  return withoutAppToken(nativeUserAgent(), app.getName());
}

/**
 * Make workers agree with their page. Dedicated, shared and service workers read only the
 * app-wide fallback, never the session UA, so without this a page and its workers report different
 * UAs, which bot and sign-in checks (Google, Turnstile) treat as forged. The app's own windows use
 * the default session, which follows the fallback too, so it is pinned to the native UA first and
 * nothing outside browser tabs changes.
 */
export function applyAppUserAgentFallback(ua: string): void {
  const native = nativeUserAgent();
  if (app.userAgentFallback === ua) return;
  if (!defaultSessionPinned) {
    session.defaultSession.setUserAgent(native);
    defaultSessionPinned = true;
  }
  app.userAgentFallback = ua;
}
