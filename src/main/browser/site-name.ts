/**
 * A site's short name for tab labels (`GitHub`, `YouTube`): the web app manifest's `short_name`,
 * else `application-name`, `apple-mobile-web-app-title` or `og:site_name` metadata.
 */
import type { Session, WebContents } from 'electron';
import type { BrowserActor } from '../../shared/browser/browser-ipc';
import { sanitizeBrowserSiteName } from '../../shared/browser/browser-url';
import { readBoundedBody } from './favicon';
import { checkNavigation } from './navigation-policy';

/** Our own isolated world, so page scripts cannot patch the DOM APIs the probe calls. */
const SITE_NAME_WORLD_ID = 1077;
const MANIFEST_MAX_BYTES = 64 * 1024;
const MANIFEST_TIMEOUT_MS = 4000;

/** Reads `{ manifest, names }` from the document head; runs in an isolated world. */
const SITE_META_PROBE = `(() => {
  const meta = (sel) => {
    const el = document.querySelector(sel);
    const v = el && el.getAttribute('content');
    return typeof v === 'string' ? v.slice(0, 200) : '';
  };
  const link = document.querySelector('link[rel~="manifest" i][href]');
  return {
    manifest: link && typeof link.href === 'string' ? link.href.slice(0, 2048) : '',
    names: [
      meta('meta[name="application-name" i]'),
      meta('meta[name="apple-mobile-web-app-title" i]'),
      meta('meta[property="og:site_name" i]'),
    ],
  };
})()`;

/** First usable short name from `candidates` (in priority order), or ''. */
export function pickSiteName(candidates: readonly unknown[]): string {
  for (const raw of candidates) {
    const name = sanitizeBrowserSiteName(raw);
    if (name) return name;
  }
  return '';
}

/** Parse the probe's untrusted result into a manifest URL and metadata names. */
export function parseSiteMetaProbe(raw: unknown): { manifest: string; names: unknown[] } {
  if (!raw || typeof raw !== 'object') return { manifest: '', names: [] };
  const o = raw as { manifest?: unknown; names?: unknown };
  return {
    manifest: typeof o.manifest === 'string' ? o.manifest : '',
    names: Array.isArray(o.names) ? o.names.slice(0, 3) : [],
  };
}

/** `short_name` and `name` from a web app manifest, fetched through the tab's session and policy. */
export async function fetchManifestNames(ses: Session, url: string, actor: BrowserActor): Promise<{ shortName: unknown; name: unknown }> {
  const none = { shortName: '', name: '' };
  const verdict = await checkNavigation(url, actor);
  if (!verdict.allowed) return none;
  try {
    // Browsers fetch manifests without credentials unless the link opts in; omit them here too.
    const response = await ses.fetch(verdict.url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS), credentials: 'omit' });
    if (!response.ok) return none;
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > MANIFEST_MAX_BYTES) return none;
    const bytes = await readBoundedBody(response, MANIFEST_MAX_BYTES);
    if (!bytes) return none;
    const manifest = JSON.parse(bytes.toString('utf8')) as unknown;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return none;
    const m = manifest as { short_name?: unknown; name?: unknown };
    return { shortName: m.short_name, name: m.name };
  } catch {
    return none;
  }
}

/**
 * The page's short name, or '' when it declares none (callers fall back to the hostname).
 * Priority: manifest `short_name`, the metadata names, then the manifest's (longer) `name`.
 */
export async function readSiteName(wc: WebContents, ses: Session, actor: BrowserActor): Promise<string> {
  let probe: { manifest: string; names: unknown[] };
  try {
    probe = parseSiteMetaProbe(await wc.executeJavaScriptInIsolatedWorld(SITE_NAME_WORLD_ID, [{ code: SITE_META_PROBE }]));
  } catch {
    return '';
  }
  const manifest = probe.manifest ? await fetchManifestNames(ses, probe.manifest, actor) : { shortName: '', name: '' };
  return pickSiteName([manifest.shortName, ...probe.names, manifest.name]);
}
