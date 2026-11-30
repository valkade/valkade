import { app } from 'electron';
import { captureUserAgent } from '../web/screenshot-network';

/** Chromium's UA without the `Electron/x` and app tokens, so sites see an ordinary Chrome. */
export function stripEmbedderTokens(ua: string, appName: string): string {
  const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ua
    .replace(/\sElectron\/\S+/g, '')
    .replace(new RegExp(`\\s${escaped}\\/\\S+`, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** The UA browser sessions send: a valid override, else the stripped default. */
export function browserUserAgent(override: string): string {
  if (override.trim()) {
    try {
      return captureUserAgent(override);
    } catch {
      // Fall through to the default; settings normalization already rejects most bad values.
    }
  }
  return stripEmbedderTokens(app.userAgentFallback, app.getName());
}
