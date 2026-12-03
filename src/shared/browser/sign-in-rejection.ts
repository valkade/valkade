/**
 * Google refuses some sign-ins in embedded browsers and sends the tab to a "Couldn't sign you in:
 * this browser or app may not be secure" page. The tab then offers to continue in the system
 * browser instead of leaving the user stuck.
 */

const GOOGLE_ACCOUNTS_HOST = 'accounts.google.com';
/** `/signin/rejected`, `/v3/signin/rejected`, `/signin/v2/rejected`. */
const REJECTED_PATH = /^\/(?:v\d+\/)?signin(?:\/v\d+)?\/rejected\/?$/i;
const SIGN_IN_FALLBACK_URL = 'https://accounts.google.com/';

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** True on Google's page that refuses sign-in from this browser. */
export function isSignInRejectedUrl(url: string): boolean {
  const parsed = parse(url);
  return !!parsed && parsed.protocol === 'https:' && parsed.hostname === GOOGLE_ACCOUNTS_HOST && REJECTED_PATH.test(parsed.pathname);
}

function isSafeWebUrl(parsed: URL | null): parsed is URL {
  return !!parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
}

/**
 * Where the system browser should pick up: on Google's rejection page, the sign-in it refused
 * (its `continue` link, when that is http(s)), else Google's sign-in; any other http(s) page as is.
 * Null for anything else (about:blank, file:, …), which never leaves the app.
 */
export function systemBrowserUrl(url: string): string | null {
  const parsed = parse(url);
  if (!isSafeWebUrl(parsed)) return null;
  if (!isSignInRejectedUrl(url)) return parsed.href;
  const next = parse(parsed.searchParams.get('continue') ?? '');
  return isSafeWebUrl(next) ? next.href : SIGN_IN_FALLBACK_URL;
}
