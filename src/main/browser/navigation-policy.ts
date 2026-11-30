/**
 * Where an integrated-browser tab may go. One policy for the engine (will-navigate, request
 * pipeline) and the agent broker, so the two can never disagree.
 *
 * - Everyone: http(s) and about:blank only; never credentials in the URL, `file:`, `javascript:`,
 *   or the app's own schemes (nemo-asset serves workspace files on the default session).
 * - The agent additionally: every resolved address must be public or loopback (dev servers),
 *   and loopback ports the app itself listens on are off limits (Python sidecar, brokers, bridge).
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { BrowserActor } from '../../shared/browser/browser-ipc';
import { BROWSER_BLANK_URL, BROWSER_URL_MAX_LENGTH } from '../../shared/browser/browser-url';
import { isPublicCaptureAddress, type CaptureResolver } from '../web/screenshot-network';

export type NavigationVerdict = { allowed: true; url: string } | { allowed: false; reason: string };

/** Sync result: allowed, refused, or "resolve `host` and run {@link checkResolvedAddresses}". */
export type SyncNavigationVerdict = NavigationVerdict | { allowed: 'needs-dns'; url: string; host: string; port: number };

const reservedPorts = new Set<number>();

/** Mark a loopback port the app owns; agent navigation to it is refused. */
export function reserveLoopbackPort(port: number): void {
  if (Number.isInteger(port) && port > 0 && port < 65536) reservedPorts.add(port);
}

export function releaseLoopbackPort(port: number): void {
  reservedPorts.delete(port);
}

export function isReservedLoopbackPort(port: number): boolean {
  return reservedPorts.has(port);
}

const SUBFRAME_SCHEMES = new Set(['data:', 'blob:']);

function defaultPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return address.startsWith('127.');
  return family === 6 && (address === '::1' || address === '0:0:0:0:0:0:0:1');
}

export function isLoopbackHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost');
}

/** Public internet or this machine; never LAN, link-local, CGNAT, metadata or multicast. */
export function isAgentAllowedAddress(address: string): boolean {
  return isLoopbackAddress(address) || isPublicCaptureAddress(address);
}

/**
 * Scheme/shape rules plus everything decidable without DNS. `subframe` additionally allows
 * `data:`/`blob:` documents inside iframes (never for top-level navigations).
 */
export function checkNavigationSync(raw: string, actor: BrowserActor, opts: { subframe?: boolean } = {}): SyncNavigationVerdict {
  if (typeof raw !== 'string' || !raw || raw.length > BROWSER_URL_MAX_LENGTH * 4) {
    return { allowed: false, reason: 'Invalid address.' };
  }
  if (raw === BROWSER_BLANK_URL || raw === 'about:srcdoc') return { allowed: true, url: raw };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: 'Invalid address.' };
  }
  if (opts.subframe && SUBFRAME_SCHEMES.has(url.protocol) && actor === 'user') {
    return { allowed: true, url: raw };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { allowed: false, reason: `The ${url.protocol.replace(/:$/, '')}: scheme cannot be opened in the browser.` };
  }
  if (url.username || url.password) return { allowed: false, reason: 'Addresses with credentials are blocked.' };
  if (actor === 'user') return { allowed: true, url: url.href };
  if (url.href.length > BROWSER_URL_MAX_LENGTH) return { allowed: false, reason: 'Address is too long.' };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = defaultPort(url);
  if (isIP(host)) {
    return checkResolvedAddresses(url.href, [host], port);
  }
  if (isLoopbackHostname(host)) {
    return checkResolvedAddresses(url.href, ['127.0.0.1'], port);
  }
  if (!host.includes('.')) return { allowed: false, reason: 'Single-label hosts (LAN names) are blocked for the agent.' };
  return { allowed: 'needs-dns', url: url.href, host, port };
}

/** Agent rule for resolved addresses: all public, or loopback on a port the app does not own. */
export function checkResolvedAddresses(url: string, addresses: readonly string[], port: number): NavigationVerdict {
  if (!addresses.length) return { allowed: false, reason: 'The host did not resolve.' };
  for (const address of addresses) {
    if (!isAgentAllowedAddress(address)) {
      return { allowed: false, reason: 'Private network addresses are blocked for the agent.' };
    }
    if (isLoopbackAddress(address) && reservedPorts.has(port)) {
      return { allowed: false, reason: 'That local port belongs to ValkAde and is blocked for the agent.' };
    }
  }
  return { allowed: true, url };
}

const DNS_CACHE_MS = 30_000;
const dnsCache = new Map<string, { at: number; addresses: string[] }>();

const defaultResolver: CaptureResolver = (name) => lookup(name, { all: true, verbatim: true });

/** Full check including DNS for the agent. Every answer is validated (no "first answer wins"). */
export async function checkNavigation(
  raw: string,
  actor: BrowserActor,
  opts: { subframe?: boolean; resolve?: CaptureResolver } = {},
): Promise<NavigationVerdict> {
  const verdict = checkNavigationSync(raw, actor, opts);
  if (verdict.allowed !== 'needs-dns') return verdict;
  const cached = dnsCache.get(verdict.host);
  let addresses: string[];
  if (cached && Date.now() - cached.at < DNS_CACHE_MS && !opts.resolve) {
    addresses = cached.addresses;
  } else {
    try {
      addresses = (await (opts.resolve ?? defaultResolver)(verdict.host)).map((a) => a.address);
    } catch {
      return { allowed: false, reason: 'The host did not resolve.' };
    }
    if (!opts.resolve) {
      if (dnsCache.size > 256) dnsCache.clear();
      dnsCache.set(verdict.host, { at: Date.now(), addresses });
    }
  }
  return checkResolvedAddresses(verdict.url, addresses, verdict.port);
}

/** Test hook. */
export function resetNavigationPolicyForTests(): void {
  reservedPorts.clear();
  dnsCache.clear();
}
