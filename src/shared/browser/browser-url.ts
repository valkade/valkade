/**
 * URL rules shared by the address bar, persisted tabs and main's navigation policy.
 * Pure (no Node or Electron imports).
 */
export const BROWSER_URL_MAX_LENGTH = 2048;
export const BROWSER_TITLE_MAX_LENGTH = 200;
export const BROWSER_SITE_NAME_MAX_LENGTH = 40;
export const BROWSER_BLANK_URL = 'about:blank';
export const DEFAULT_SEARCH_URL_TEMPLATE = 'https://duckduckgo.com/?q={query}';

/**
 * Parse a URL a browser tab may show: http(s) without credentials, or `about:blank`.
 * Returns the normalized href, or null.
 */
export function normalizeBrowserUrl(raw: unknown, opts: { stripHash?: boolean } = {}): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > BROWSER_URL_MAX_LENGTH) return null;
  if (text === BROWSER_BLANK_URL) return BROWSER_BLANK_URL;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (opts.stripHash) url.hash = '';
  const href = url.href;
  return href.length > BROWSER_URL_MAX_LENGTH ? null : href;
}

/** Strip control characters and cap a page title for display and persistence. */
export function sanitizeBrowserTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, BROWSER_TITLE_MAX_LENGTH);
}

/**
 * A site's short name (e.g. `GitHub`) for tab labels: sanitized like a title, and refused (empty)
 * when longer than {@link BROWSER_SITE_NAME_MAX_LENGTH} — a long "site name" is usually a tagline.
 */
export function sanitizeBrowserSiteName(raw: unknown): string {
  const name = sanitizeBrowserTitle(raw);
  return name.length <= BROWSER_SITE_NAME_MAX_LENGTH ? name : '';
}

/** Short label for a URL's host: `www.github.com` → `github.com`; '' for non-http(s) or invalid URLs. */
export function browserHostLabel(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export type AddressBarResolution =
  | { kind: 'url'; url: string }
  | { kind: 'search'; url: string }
  | { kind: 'blocked'; reason: string };

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const HOST_PORT_RE = /^[^\s/:?#]+:\d{1,5}(?:[/?#]|$)/;
const LOCALHOST_RE = /^(?:localhost|[^\s/:?#]+\.localhost)(?::\d{1,5})?(?:[/?#]|$)/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#]|$)/;
const DOTTED_HOST_RE = /^[^\s/?#]+\.[^\s/?#]+(?:[/?#]|$)/;

/**
 * Turn address-bar text into a URL, a search, or a refusal. `searchTemplate` contains `{query}`.
 * Non-http schemes are refused rather than searched so `javascript:` never runs.
 */
export function resolveAddressBarInput(text: string, searchTemplate: string): AddressBarResolution {
  const input = text.trim();
  if (!input) return { kind: 'blocked', reason: 'Empty address.' };
  if (input === BROWSER_BLANK_URL) return { kind: 'url', url: BROWSER_BLANK_URL };
  if (SCHEME_RE.test(input) && !HOST_PORT_RE.test(input)) {
    const url = normalizeBrowserUrl(input);
    return url ? { kind: 'url', url } : { kind: 'blocked', reason: 'Only http and https addresses can be opened.' };
  }
  if (!/\s/.test(input)) {
    // Local addresses default to http (dev servers rarely have TLS); public hosts to https.
    const local = LOCALHOST_RE.test(input) || IPV4_RE.test(input) || HOST_PORT_RE.test(input);
    if (local || DOTTED_HOST_RE.test(input)) {
      const url = normalizeBrowserUrl((local ? 'http://' : 'https://') + input);
      if (url) return { kind: 'url', url };
    }
  }
  const template = searchTemplate.includes('{query}') ? searchTemplate : DEFAULT_SEARCH_URL_TEMPLATE;
  const url = normalizeBrowserUrl(template.replace('{query}', encodeURIComponent(input)));
  return url ? { kind: 'search', url } : { kind: 'blocked', reason: 'The search address template is invalid.' };
}
